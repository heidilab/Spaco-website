import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { FieldValue } from 'firebase-admin/firestore';
import type { BookingRecord } from '@/types';
import { requireAdmin } from '@/lib/adminAuth';
import { computeGrandTotal, restoreBlockedSlotsIfMissing } from '@/lib/finalizeBooking';
import { creditPendingOverflowPoints } from '@/lib/bookingLifecycle';
import { amountOwed } from '@/lib/bookingMoney';
import { consumeBookingRewards } from '@/lib/bookingRewards';

export const runtime = 'nodejs';

/**
 * POST /api/admin/booking-record-offline-payment
 *   { bookingId, rentalAmount, addOnAmount, depositAmount, method, note?, recordedBy }
 *
 * Records an offline payment (FPS / bank / cash / other — Stripe is
 * REJECTED per Heidi's spec) on the booking WITHOUT inflating
 * pricing.subtotal / pricing.securityDeposit / pricing.deposit. This
 * is the canonical "已於線下付款" path: the booking's owed total was
 * already locked in at creation / edit time, and recording what the
 * customer paid offline only updates payments[] + balanceDue —
 * never changes what they're supposed to owe.
 *
 * Contrast with the legacy booking-edit-followup payment branch
 * which bumped pricing.subtotal by `rental + addOn` (designed for
 * "extend booking + record the extra charge" — that flow is gone now
 * because admin edits add-ons in the edit panel; pricing recompute
 * happens via updateBookingDateTime on save).
 */
export async function POST(req: NextRequest) {
  const _gate = await requireAdmin(req, 'bookings');
  if (!_gate.ok) return _gate.res;

  try {
    const body = await req.json() as {
      bookingId?: string;
      amount?: number;
      method?: 'fps' | 'bank' | 'cash' | 'other';
      note?: string;
      paidDate?: string;
      /** true = money OUT to the customer (退款/賠償) — stored as a
       *  NEGATIVE payments[] entry so 已收/尾數/finance all net off. */
      isRefund?: boolean;
      recordedBy?: string;
    };
    const { bookingId } = body;
    if (!bookingId) {
      return NextResponse.json({ error: 'bookingId required' }, { status: 400 });
    }
    // Stripe entries are webhook-only.
    if ((body.method as string) === 'stripe') {
      return NextResponse.json(
        { error: 'Stripe payments cannot be entered manually. Use FPS / bank / cash / other.' },
        { status: 400 },
      );
    }
    // Cents are real money: a $0.5 尾數 (half-child drink rounding) must be
    // recordable; Math.floor turned it into 0 and refused it (2026-12-12).
    const total = Math.max(0, Math.round((Number(body.amount) || 0) * 100) / 100);
    if (total <= 0) {
      return NextResponse.json({ error: 'amount must be > 0' }, { status: 400 });
    }

    const ref = adminDb.collection('bookings').doc(bookingId);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }
    const booking = { id: snap.id, ...snap.data() } as BookingRecord;

    // Recompute balanceDue from the CANONICAL primitives formula
    // (baseCharge + addOnTotal − promo − points + securityDeposit), the
    // same computeGrandTotal used by the KPay webhook + scans, with
    // payments[] as the source of truth for what's been paid. Previously
    // this used pricing.subtotal + securityDeposit and assumed subtotal
    // was post-promo — now subtotal is stored GROSS, and this formula
    // subtracts promo/points itself, so it's correct either way.
    const grandTotal = computeGrandTotal(booking);
    const loggedSum = (booking.payments || []).reduce((s, p) => s + (p.amount || 0), 0);
    // Refunds are money OUT — flip the sign once here and every formula
    // below nets correctly.
    const signedTotal = body.isRefund ? -Math.abs(total) : total;
    // A refund (money OUT: compensation, goodwill) never raises what the
    // customer owes — before 2026-11-13 it did, and a customer given
    // HK$300 back was blocked from booking and chased for the HK$300
    // (site review #7). Refund entries are excluded from paidBase, so the
    // owed figures stay as they were; the entry still nets off in finance.
    //
    // After deposit settlement the balance is settlement-derived (see
    // computeBalanceDue — #iMp5qQYR): re-derive it from payments[] as
    // they will be after this entry, so a partial payment toward an
    // overflow reduces the real debt (Heidi 2026-10-18) and the settled
    // deposit is never re-added.
    const newBalanceDue = body.isRefund
      ? (booking.balanceDue ?? 0)
      : booking.depositRefund
        ? amountOwed({ ...booking, payments: [...(booking.payments || []), { amount: signedTotal }] })
        : Math.max(0, grandTotal - loggedSum - signedTotal);

    // Status advancement (mirrors booking-edit-followup):
    // only from upstream states; never downgrade confirmed/completed.
    const upstreamStates = new Set([
      'pending',
      'awaiting_payment',
      'awaiting_review',
      'payment_not_completed',
    ]);
    // Special case: deposit-settlement overflow.
    // If the booking is already 'confirmed' AND has a depositRefund
    // (post-event settlement was done) AND balance now hits 0, the
    // remaining payment was the deductions-exceed-deposit overflow.
    // Flip to 'completed' since the event is over and we're square.
    const settledWithOverflow =
      booking.status === 'confirmed' && !!booking.depositRefund;
    let nextStatus = booking.status;
    // Refunds never advance/downgrade status — they only log money out.
    if (!body.isRefund) {
      if (settledWithOverflow && newBalanceDue === 0) {
        nextStatus = 'completed';
      } else if (upstreamStates.has(booking.status)) {
        nextStatus = newBalanceDue === 0 ? 'confirmed' : 'awaiting_payment';
      }
    }

    const entryKind: 'initial' | 'balance' | 'topup' | 'refund' =
      body.isRefund
        ? 'refund'
        : loggedSum === 0
          ? 'initial'
          : newBalanceDue === 0
            ? 'balance'
            : 'topup';

    const update: Record<string, unknown> = {
      payments: FieldValue.arrayUnion({
        // Per-bucket allocation is no longer tracked on new offline
        // payments (Heidi's 2026-05-23 spec) — only the running total
        // matters. Legacy entries keep their bucket fields.
        rentalAmount: 0,
        addOnAmount: 0,
        depositAmount: 0,
        amount: signedTotal,
        method: body.method || 'fps',
        kind: entryKind,
        ...(body.isRefund ? { isRefund: true } : {}),
        note: body.note?.trim() || null,
        recordedBy: body.recordedBy || 'admin',
        // Admin can back-date to the day the customer ACTUALLY paid
        // (Heidi 2026-09-15) — finance exports use this date. When the
        // chosen date is today (or absent) keep the precise timestamp.
        recordedAt: (typeof body.paidDate === 'string'
          && /^\d{4}-\d{2}-\d{2}$/.test(body.paidDate)
          && body.paidDate !== new Date().toISOString().slice(0, 10))
          ? `${body.paidDate}T12:00:00.000Z`
          : new Date().toISOString(),
      }),
      balanceDue: newBalanceDue,
      status: nextStatus,
      updatedAt: FieldValue.serverTimestamp(),
      // The 30-minute slot hold is over once money is credited; leaving
      // it made every later KPay balance link fail with BOOKING_EXPIRED.
      ...(!body.isRefund && booking.pendingExpiresAt ? { pendingExpiresAt: FieldValue.delete() } : {}),
      ...(!body.isRefund && newBalanceDue === 0 && !booking.balancePaidAt
        ? { balancePaidAt: FieldValue.serverTimestamp() }
        : {}),
      ...(nextStatus === 'confirmed' && booking.status !== 'confirmed'
        ? { paymentVerifiedAt: FieldValue.serverTimestamp() }
        : {}),
    };
    await ref.update(update);

    // A booking resurrected from payment_not_completed / awaiting_* lost
    // its blocked_slots when the expiry cron swept it. Rebuild them so the
    // time stops showing as available (CWB 2026-10-31 double booking).
    let slotsRestored = false;
    if (nextStatus === 'confirmed' && booking.status !== 'confirmed') {
      try {
        slotsRestored = await restoreBlockedSlotsIfMissing({ ...booking, status: 'confirmed' });
        if (slotsRestored) console.warn('[record-offline-payment] restored blocked_slots for', bookingId);
      } catch (err) {
        console.error('[record-offline-payment] blocked_slots restore failed:', err);
      }
      // Points redeemed and the promo code are consumed the moment the
      // booking is confirmed, whichever path confirmed it (site review #6).
      try {
        await consumeBookingRewards(bookingId);
      } catch (err) {
        console.error('[record-offline-payment] rewards consumption failed:', err);
      }
    }

    // A settlement overflow now paid earns its points (review #21).
    let overflowPoints = 0;
    if (!body.isRefund && newBalanceDue === 0) {
      try { overflowPoints = await creditPendingOverflowPoints(bookingId); } catch (err) { console.error('[record-offline-payment] overflow points failed:', err); }
    }

    return NextResponse.json({
      ok: true,
      bookingId,
      newBalanceDue,
      status: nextStatus,
      slotsRestored,
      overflowPoints,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'failed' },
      { status: 500 },
    );
  }
}
