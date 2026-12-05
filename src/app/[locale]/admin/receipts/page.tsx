'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale } from 'next-intl';
import { useAuth } from '@/contexts/AuthContext';
import { getAllBookings, getBooking } from '@/lib/firestore';
import { doc, updateDoc, arrayUnion, serverTimestamp, deleteField } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { cancelBooking, setBookingStatus, effectsSummary } from '@/lib/cancelBooking';
import { BookingRecord } from '@/types';
import { findVenueNow, useVenueRegistryReady } from '@/lib/useRegistryVenue';
import { Check, X, Eye, Clock, AlertCircle } from 'lucide-react';
import { discountedSubtotal, computeGrandTotal, initialAmountDue } from '@/lib/bookingMoney';

export default function AdminReceiptsPage() {
  const locale = useLocale() as 'zh' | 'en';
  // 分店管理 venues (registry-first; the built-in list is the fallback).
  useVenueRegistryReady();
  const { user, hasPermission } = useAuth();
  const [bookings, setBookings] = useState<BookingRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewingReceipt, setViewingReceipt] = useState<string | null>(null);
  // Bookings with an approve / reject in flight. #aN5iJIbG (2026-12-05):
  // six taps on 確認 within ~300 ms each re-read the booking BEFORE the
  // first write landed, so the ±24h dedupe saw no payments and six
  // identical HK$9,250 rows were appended (1 ms apart). One click per
  // booking until its handler finishes; the button is disabled meanwhile.
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(new Set());
  const markBusy = (id: string): boolean => {
    if (busyRef.current.has(id)) return false;
    busyRef.current.add(id);
    setBusyIds(new Set(busyRef.current));
    return true;
  };
  const clearBusy = (id: string) => {
    busyRef.current.delete(id);
    setBusyIds(new Set(busyRef.current));
  };
  const canAccess = hasPermission('bookings');

  useEffect(() => {
    if (!canAccess) return;
    loadBookings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAccess]);

  const loadBookings = async () => {
    try {
      // 'awaiting_review' = customer uploaded receipt, awaiting admin verify.
      // 'awaiting_payment' = chose offline payment but no receipt yet —
      // those should still surface here so admin can chase them.
      const [review, awaiting] = await Promise.all([
        getAllBookings('awaiting_review'),
        getAllBookings('awaiting_payment'),
      ]);
      // Show receipts uploaded first (highest priority for admin), then
      // awaiting-payment offline bookings without receipt yet.
      setBookings([
        ...review,
        ...awaiting.filter((b) => b.paymentMethod !== 'stripe' && !b.receiptUrl),
      ]);
    } catch (err) {
      console.error('[admin/receipts] load failed:', err);
      setBookings([]);
    } finally {
      setLoading(false);
    }
  };

  const handleApprove = async (bookingId: string) => {
    if (!markBusy(bookingId)) return;
    try {
      await approveReceipt(bookingId);
    } finally {
      clearBusy(bookingId);
    }
  };

  const approveReceipt = async (bookingId: string) => {
    // Re-read the booking — Heidi reported that approving a BALANCE
    // receipt left both balanceDue and payments[] untouched, so the
    // booking still showed "未付尾數" with no new audit row. Fix:
    //   1. Detect whether this is a balance receipt (paymentVerifiedAt
    //      already set + balanceDue > 0) or an initial deposit receipt.
    //   2. Append a payments[] entry split into the three buckets
    //      (場租 / 附加項目 / 按金) using bucket-fill in opposite
    //      directions: initial fills 按金 → 場租 → 附加項目 (front
    //      end first), balance fills 附加項目 → 場租 → 按金 (back
    //      end first) so the same booking's two charges don't both
    //      target the same bucket. PaymentHistory's synth row
    //      handles whatever's still missing.
    //   3. For balance: also clear balanceDue + stamp balancePaidAt.
    const booking = await getBooking(bookingId);
    if (!booking) {
      console.warn('[handleApprove] booking missing:', bookingId);
      return;
    }

    const isBalanceReceipt =
      !!booking.paymentVerifiedAt && (booking.balanceDue ?? 0) > 0;
    // Initial receipt = deposit − points (what the FPS page told the
    // customer to transfer). Approving raw pricing.deposit recorded a full
    // payment while the confirmation step still deducted the points
    // (#dZzBW1b6, #jmSeFTvD — 2026-10-18).
    const paidAmount = isBalanceReceipt
      ? (booking.balanceDue ?? 0)
      : initialAmountDue(booking);

    // Hard guard — refuse re-approving a confirmed booking when there's
    // nothing left to settle. #jMW2skDl: admin clicked Approve twice 14
    // min apart on the SAME receipt, the prior ±5-min dedupe window
    // missed it, and a phantom \$2,400 payment got logged. After this
    // guard the second click no-ops with a clear message instead.
    if (
      booking.status === 'confirmed'
      && !!booking.paymentVerifiedAt
      && (booking.balanceDue ?? 0) <= 0
    ) {
      alert(locale === 'zh'
        ? '⚠️ 此預訂已完成付款（無待收尾數），唔需要再 approve 同一張入數紙。\n\n如客人交咗額外款項（例如加人、加附加服務）,請喺後台「預訂詳情」用「已於線下付款」 / 「記錄額外付款」入賬,而唔好喺呢度重新 approve。'
        : '⚠️ Booking already fully paid — nothing left to approve. If the customer transferred extra (pax upgrade etc), record it via 「已於線下付款」 on the booking detail page.');
      return;
    }

    if (paidAmount > 0) {
      // Per-bucket capacity = bucket total − already-logged amount.
      // Synth (in PaymentHistory) fills whatever neither this nor a
      // future entry covers, so we don't subtract synth here.
      const baseCharge = booking.pricing.baseCharge || 0;
      const addOnTotal = booking.pricing.addOnTotal || 0;
      const securityDeposit = booking.pricing.securityDeposit || 0;
      const loggedRental = (booking.payments || []).reduce((s, p) => s + (p.rentalAmount || 0), 0);
      const loggedAddOn = (booking.payments || []).reduce((s, p) => s + (p.addOnAmount || 0), 0);
      const loggedDeposit = (booking.payments || []).reduce((s, p) => s + (p.depositAmount || 0), 0);
      let capRental = Math.max(0, baseCharge - loggedRental);
      let capAddOn = Math.max(0, addOnTotal - loggedAddOn);
      let capDeposit = Math.max(0, securityDeposit - loggedDeposit);

      let rentalAmount = 0;
      let addOnAmount = 0;
      let depositAmount = 0;
      let remaining = paidAmount;
      if (isBalanceReceipt) {
        // Balance fills the END buckets first — the customer's initial
        // payment was already against deposit + rental, so what's
        // left is typically post-edit add-ons.
        addOnAmount = Math.min(remaining, capAddOn); remaining -= addOnAmount; capAddOn -= addOnAmount;
        rentalAmount = Math.min(remaining, capRental); remaining -= rentalAmount; capRental -= rentalAmount;
        depositAmount = Math.min(remaining, capDeposit); remaining -= depositAmount; capDeposit -= depositAmount;
      } else {
        // Initial fills the FOUNDATIONAL buckets first — refundable
        // deposit + venue rental cover the booking's commitment;
        // anything left spills into add-ons.
        depositAmount = Math.min(remaining, capDeposit); remaining -= depositAmount; capDeposit -= depositAmount;
        rentalAmount = Math.min(remaining, capRental); remaining -= rentalAmount; capRental -= rentalAmount;
        addOnAmount = Math.min(remaining, capAddOn); remaining -= addOnAmount; capAddOn -= addOnAmount;
      }
      // Edge case — if buckets are full but customer somehow paid
      // more, dump the overflow into add-ons so the entry total still
      // matches paidAmount exactly.
      addOnAmount += remaining;

      // Dedupe guard — extended to ±24h after #jMW2skDl logged a
      // duplicate \$2,400 from admin clicking Approve twice 14 min apart
      // (prior 5-min window missed it). Same calendar-day dedupe is the
      // right granularity for human-driven approve clicks: a customer
      // realistically doesn't transfer the IDENTICAL amount via the
      // SAME method twice within 24h for two separate things.
      // Also added a hard guard above that refuses re-approve on fully-
      // paid bookings — this dedupe is the secondary line of defence
      // for balance-receipt double-clicks.
      const method = (booking.paymentMethod || 'fps') as 'fps' | 'bank' | 'stripe' | 'cash' | 'other';
      const nowMs = Date.now();
      const ONE_DAY = 24 * 60 * 60 * 1000;
      const existing = (booking.payments || []).find((p) => {
        if (p.method !== method) return false;
        if (Math.abs((p.amount || 0) - paidAmount) > 1) return false;   // exact-ish match
        const ts = p.recordedAt;
        let pMs = 0;
        if (typeof ts === 'string') pMs = new Date(ts).getTime();
        else if ((ts as { toMillis?: () => number })?.toMillis) pMs = (ts as { toMillis: () => number }).toMillis();
        else if ((ts as { seconds?: number })?.seconds) pMs = ((ts as { seconds: number }).seconds) * 1000;
        return Math.abs(nowMs - pMs) < ONE_DAY;
      });
      // Money only here. The status flip is left to setBookingStatus
      // below: since 978f8cd (2026-11-14) the confirmation effects
      // (customer email, passcode, staff + supplier notices) run on the
      // server only when the booking BECOMES confirmed, and writing
      // status='confirmed' first made the server see a booking that was
      // already confirmed — #aN5iJIbG / #LW2j3W3l (2026-12-05) have
      // statusEffects {gcal, rewards, slots} and no finalize.* keys, so
      // FPS customers got no confirmation email for three weeks.
      const update: Record<string, unknown> = {
        paymentVerifiedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        // Clear the 30-minute slot hold now that money is credited. The
        // hold was never removed on FPS approval, so a later KPay balance
        // link (e.g. admin added guests) was refused as BOOKING_EXPIRED.
        pendingExpiresAt: deleteField(),
      };
      if (!existing) {
        update.payments = arrayUnion({
          rentalAmount,
          addOnAmount,
          depositAmount,
          amount: paidAmount,
          method,
          kind: isBalanceReceipt ? 'balance' : 'initial',
          note: null,
          recordedBy: 'admin-receipt-approve',
          recordedAt: new Date().toISOString(),
        });
      }
      // ALWAYS re-store balanceDue from the canonical formula — the old
      // code only cleared it for BALANCE receipts, so an admin-created
      // booking paid in full via its link took the 'initial' branch and
      // kept its stale 尚欠 forever (#rxjuHshl: paid 2,624, still
      // showing 尚欠 2,624 — Heidi 2026-09-17).
      const priorLogged = (booking.payments || []).reduce((s, p) => s + (p.amount || 0), 0);
      const newLoggedSum = priorLogged + (existing ? 0 : paidAmount);
      const newBalance = Math.max(0, computeGrandTotal(booking) - newLoggedSum);
      update.balanceDue = newBalance;
      if (newBalance === 0 && !booking.balancePaidAt) {
        update.balancePaidAt = serverTimestamp();
      }
      await updateDoc(doc(db, 'bookings', bookingId), update);
    } else {
      // No amount to record (rare — corrupt booking). The status flip
      // (and the slot-hold release) happens in setBookingStatus below.
      await updateDoc(doc(db, 'bookings', bookingId), { paymentVerifiedAt: serverTimestamp(), pendingExpiresAt: deleteField() });
    }

    // Everything a confirmed booking needs, once, on the server
    // (lib/bookingLifecycle → finalizeConfirmedBooking): slots rebuilt
    // with a conflict check, points / promo consumed, the confirmation
    // email to the customer, the passcode, the staff and supplier
    // notices, the Calendar event — each step recorded on the booking.
    try {
      const r = await setBookingStatus(bookingId, 'confirmed', {
        uid: user?.uid, email: user?.email || undefined, displayName: user?.displayName || undefined,
      }, { customerEmail: true });
      const note = effectsSummary(r.effects, r.errors, locale === 'zh');
      if (note) alert(note);
      else if (r.slots === 'conflict') alert(locale === 'zh' ? '⚠️ 時段已被另一張單佔用，呢張單已標記為「需要覆核」。' : '⚠️ The time is taken by another booking; this one is flagged for review.');
    } catch (err) {
      alert((locale === 'zh' ? '確認後續工作失敗：' : 'Confirmation follow-up failed: ') + (err instanceof Error ? err.message : 'unknown'));
    }
    await loadBookings();
  };

  const handleReject = async (bookingId: string) => {
    if (!markBusy(bookingId)) return;
    try {
      await rejectReceipt(bookingId);
    } finally {
      clearBusy(bookingId);
    }
  };

  const rejectReceipt = async (bookingId: string) => {
    // Rejecting a receipt cancels the booking — irreversible, confirm
    // first + log who rejected (Heidi's 2026-05-23 spec).
    if (!confirm(
      locale === 'zh'
        ? `⚠️ 確定拒絕呢張入數紙？\n\n會即時取消預訂 #${bookingId.slice(0, 8)}，釋放時段並通知客人。取消後不能還原。`
        : `⚠️ Reject this receipt?\n\nBooking #${bookingId.slice(0, 8)} is cancelled immediately, the slot is released, and the customer is notified. Cannot be undone.`,
    )) return;
    await cancelBooking(bookingId, {
      uid: user?.uid,
      email: user?.email || undefined,
      displayName: user?.displayName || undefined,
    });
    await loadBookings();
  };

  if (!canAccess) {
    return <div className="text-center py-20 text-muted">{locale === 'zh' ? '無權限存取' : 'Access Denied'}</div>;
  }

  // Check for expired bookings (>24hrs since creation)
  const now = Date.now();
  const isExpired = (booking: BookingRecord) => {
    if (!booking.createdAt) return false;
    const created = (booking.createdAt as { seconds: number }).seconds * 1000;
    return now - created > 24 * 60 * 60 * 1000;
  };

  return (
    <div>
      <h1 className="text-heading mb-8">
        {locale === 'zh' ? '待確認入數紙' : 'Pending Receipts'}
      </h1>

      {loading ? (
        <div className="animate-pulse text-muted">Loading...</div>
      ) : bookings.length === 0 ? (
        <div className="glass-card p-12 text-center">
          <Check size={48} className="mx-auto mb-4 text-green-300" />
          <p className="text-muted">
            {locale === 'zh' ? '暫無待確認的入數紙' : 'No pending receipts'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {bookings.map((booking) => {
            const venue = findVenueNow(booking.venueId);
            const expired = isExpired(booking);
            const createdAt = booking.createdAt
              ? new Date((booking.createdAt as { seconds: number }).seconds * 1000)
              : null;
            const deadline = createdAt
              ? new Date(createdAt.getTime() + 24 * 60 * 60 * 1000)
              : null;

            return (
              <div key={booking.id} className={`glass-card p-6 ${expired ? 'border border-red-300/60 bg-red-50/40' : ''}`}>
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="space-y-2">
                    <div className="flex items-center gap-3">
                      <h3 className="font-bold text-lg">{venue?.name[locale] || booking.venueId}</h3>
                      {expired && (
                        <span className="flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-600">
                          <AlertCircle size={12} /> {locale === 'zh' ? '已超時' : 'Expired'}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-4 text-sm text-muted">
                      <span>{booking.date}</span>
                      <span>{booking.startTime} - {booking.endTime}</span>
                      <span>{booking.guestCount} {locale === 'zh' ? '人' : 'pax'}</span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-muted">
                      <Clock size={12} />
                      {deadline && (
                        <span>
                          {locale === 'zh' ? '截止：' : 'Deadline: '}
                          {deadline.toLocaleString(locale === 'zh' ? 'zh-HK' : 'en-HK')}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-4">
                    <div className="text-right">
                      {/* 小計 shown POST-promo via the shared money helper —
                       *  the gross figure confused staff (#2026-09-04 SW-B:
                       *  \$7,875 gross vs \$7,250 net after DRINK promo).
                       *  Second line = the amount the customer should have
                       *  transferred (pricing.deposit), labelled 應付. */}
                      <p className="text-xl font-bold">
                        HK${discountedSubtotal(booking.pricing.subtotal, booking.promoDiscount).toLocaleString()}
                      </p>
                      <p className="text-xs text-muted">
                        {locale === 'zh' ? '應付' : 'Due'}: HK${initialAmountDue(booking).toLocaleString()}
                        {(booking.pointsDiscount || 0) > 0 && (
                          <span className="ml-1 text-violet-600">
                            {locale === 'zh' ? `（已扣積分 HK$${booking.pointsDiscount}）` : ` (after HK$${booking.pointsDiscount} points)`}
                          </span>
                        )}
                      </p>
                    </div>

                    <div className="flex gap-2">
                      {booking.receiptUrl && (
                        <button
                          onClick={() => setViewingReceipt(booking.receiptUrl)}
                          className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center hover:bg-blue-100 transition-colors"
                          title={locale === 'zh' ? '查看入數紙' : 'View Receipt'}
                        >
                          <Eye size={16} />
                        </button>
                      )}
                      <button
                        onClick={() => handleApprove(booking.id)}
                        disabled={busyIds.has(booking.id)}
                        className="w-10 h-10 rounded-xl bg-green-50 text-green-600 flex items-center justify-center hover:bg-green-100 transition-colors disabled:opacity-40 disabled:cursor-wait"
                        title={locale === 'zh' ? '確認' : 'Approve'}
                      >
                        <Check size={16} />
                      </button>
                      <button
                        onClick={() => handleReject(booking.id)}
                        disabled={busyIds.has(booking.id)}
                        className="w-10 h-10 rounded-xl bg-red-50 text-red-600 flex items-center justify-center hover:bg-red-100 transition-colors disabled:opacity-40 disabled:cursor-wait"
                        title={locale === 'zh' ? '拒絕' : 'Reject'}
                      >
                        <X size={16} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Receipt Viewer Modal */}
      {viewingReceipt && (
        <>
          <div className="fixed inset-0 bg-charcoal/50 z-50" onClick={() => setViewingReceipt(null)} />
          <div className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-50 max-w-lg w-full mx-4">
            <div className="glass-strong rounded-3xl p-4 shadow-glass-lg">
              <div className="flex justify-between items-center mb-4 px-2">
                <h3 className="font-bold">{locale === 'zh' ? '入數紙截圖' : 'Payment Receipt'}</h3>
                <button onClick={() => setViewingReceipt(null)} className="w-8 h-8 rounded-lg bg-cream flex items-center justify-center">
                  <X size={16} />
                </button>
              </div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={viewingReceipt} alt="Receipt" className="w-full rounded-2xl" />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
