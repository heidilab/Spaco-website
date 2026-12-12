import { promoEligibilityReason } from '@/lib/promoEligibility';
import { NextRequest, NextResponse } from 'next/server';
import { getPeakDayAdmin } from '@/lib/peakDaysAdmin';
import { resolvePeakRule, effectiveMinGuests, effectiveMinHours, swSplitBlocked } from '@/lib/peakDayRules';
import { adminDb } from '@/lib/firebaseAdmin';
import { FieldValue } from 'firebase-admin/firestore';
import { adminVerifyIdToken } from '@/lib/adminAuth';
import { getVenueById } from '@/lib/venues';
import { getVenueByIdServer, venuesSharingSpaceServer } from '@/lib/venueRegistryServer';
import { calculatePricing, peakSurchargeOverrideOf, calculateDeposit, adultEquivalent, venueDrinksIncluded, subtractHours, stampAddOnPrices,
} from '@/lib/pricing';
import { loadAddOnConfigServer } from '@/lib/addOnConfigServer';
import { loadBookingRulesServer } from '@/lib/bookingRulesServer';
import { loadPackagesServer } from '@/lib/packageRegistryServer';
import { addOnBlockedBySettings } from '@/lib/addOnConfig';
import { calcPromoDiscount } from '@/lib/promoCodes';
import { getHoliday } from '@/lib/hkHolidays';
import { BookingInputError, bookingInterval, finiteNumber, pricePackage, validateAddOns, sanitizeAdminDiscount } from '@/lib/bookingSecurity';
import { adminDiscountAmount } from '@/lib/bookingMoney';
import { finalizeHotpotAddOns, hotpotSelectionError, hotpotTooLate, isHotpotAddOn, normalizeHotpotAddOns } from '@/lib/hotpot';
import type { PromoCode } from '@/types';
import { assertNoSettlementDebt } from '@/lib/settlementDebtServer';
import { overlappingBookings, type OverlapBooking, type OverlapWindow } from '@/lib/bookingOverlap';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Server-side isWeekend from a date string (Fri/Sat/public holiday/eve),
 *  matching updateBookingDateTime + the booking form. */
function serverIsWeekend(dateStr: string): boolean {
  const day = new Date(`${dateStr}T00:00:00`).getDay();
  const holiday = getHoliday(dateStr);
  const next = new Date(`${dateStr}T00:00:00`);
  next.setDate(next.getDate() + 1);
  const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
  const eve = getHoliday(nextStr);
  return day === 5 || day === 6 || holiday?.type === 'public' || eve?.type === 'public';
}

// Returns a stable lock-document key for the physical space containing
// venueId. All venues sharing the same room map to the same key so that
// concurrent bookings for sw-a and sw-ab contend on the same lock.
function physicalSpaceLockKey(venueId: string): string {
  const swGroup = new Set(['sw-a', 'sw-b', 'sw-ab']);
  if (swGroup.has(venueId)) return 'sw-physical';
  return venueId;
}

const toMin = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + (m || 0);
};

/**
 * POST /api/bookings/create
 *
 * Atomic alternative to the client-side createBooking() in firestore.ts.
 * Runs a Firestore Admin SDK transaction that:
 *   1. Reads a physical-space lock document to force transaction contention
 *      between any two concurrent bookings for the same venue + date.
 *   2. Reads all blocked_slots for the affected venue group + dates.
 *   3. Checks for time-window conflicts (throws SLOT_CONFLICT on overlap).
 *   4. Creates the booking document.
 *   5. Creates booking + cleaning blocked_slot documents.
 *   6. Optionally marks a booking_draft as claimed (when draftId is present).
 *
 * Because steps 1–6 are inside a single Firestore transaction, two
 * simultaneous requests for the same slot cannot both succeed: the one that
 * commits first updates the lock document, causing the other to retry; on
 * retry it finds the blocked_slots and returns SLOT_CONFLICT.
 *
 * Body: all fields that createBooking() accepts, plus an optional `draftId`
 * to atomically claim an admin-issued booking draft.
 *
 * Response 200: { bookingId: string }
 * Response 409: { error: "SLOT_CONFLICT" | "DRAFT_CLAIMED" | "DRAFT_NOT_FOUND" }
 * Response 500: { error: string }
 */
export async function POST(req: NextRequest) {
  try {
  const submitted = await req.json();
  // 附加服務管理 settings — same prices and availability the customer saw.
  await loadAddOnConfigServer();
  await loadPackagesServer(); // 套餐管理
  await loadBookingRulesServer(); // 預訂規則: deposit tiers, instalment
  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return NextResponse.json({ error: 'missing-token' }, { status: 401 });
  let uid: string;
  try { uid = (await adminVerifyIdToken(token)).uid; }
  catch { return NextResponse.json({ error: 'invalid-token' }, { status: 401 }); }
  // Unpaid post-event settlement debt blocks every new booking, including
  // CS links, until it is paid (Heidi 2026-10-18).
  await assertNoSettlementDebt(uid);
  let draftVersion: FirebaseFirestore.Timestamp | undefined;
  let body = submitted;
  if (submitted.draftId) {
    if (typeof submitted.draftId !== 'string' || submitted.draftId.includes('/')) throw new BookingInputError('INVALID_DRAFT');
    const snapshot = await adminDb.collection('booking_drafts').doc(submitted.draftId).get();
    const draft = snapshot.data();
    if (!draft) return NextResponse.json({ error: 'DRAFT_NOT_FOUND' }, { status: 404 });
    if (draft.status !== 'pending' || draft.claimedBy || !draft.expiresAt?.toMillis || draft.expiresAt.toMillis() <= Date.now()) {
      return NextResponse.json({ error: 'DRAFT_EXPIRED_OR_CLAIMED' }, { status: 409 });
    }
    draftVersion = snapshot.updateTime;
    // Every commercial term comes from the staff-issued document, never its client copy.
    body = { ...draft, draftId: submitted.draftId, draftIdField: submitted.draftId,
      whatsappPhone: submitted.whatsappPhone || draft.customerWhatsapp,
      refundDetails: submitted.refundDetails, paymentMethod: submitted.paymentMethod };
  }
  const {
    venueId,
    date,
    startTime,
    endTime,
    endDate,
    draftId,       // route param: if set, claim this draft atomically
    ...rest
  } = body;

  if (!venueId || !date || !startTime || !endTime) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // ── SERVER-RECOMPUTE the money fields (override, never reject — a legit
  // booking's client values already match, a tampered one gets corrected).
  // Registry first (admin-managed pricing/flags), static as fallback.
  const venue = (await getVenueByIdServer(venueId)) ?? getVenueById(venueId);
  if (!venue || venue.active === false) {
    return NextResponse.json({ error: 'VENUE_OFFLINE' }, { status: 400 });
  }
  // A 商業租場 link (staff-issued draft only) may carry no head count: the
  // rent is a typed amount, not per head. 0 = not given.
  const isCommercial = !!draftId && rest.isCommercial === true;
  const guestCount = finiteNumber(rest.guestCount, isCommercial ? 0 : 1, venue.capacity.max);
  const childCount = finiteNumber(rest.childCount ?? 0, 0, guestCount);
  if (!Number.isInteger(guestCount) || !Number.isInteger(childCount)) throw new BookingInputError('INVALID_GUESTS');
  const adultCount = guestCount - childCount;
  // Customer self-bookings: hotpot rules are enforced here too (the form
  // already blocks, this stops a hand-built request). The 15 line is the
  // CHARGED headcount (a child counts ½). The extra soup base is dropped
  // once that headcount includes two, blank soup picks are stripped, a
  // hotpot package without a soup per pot is refused, and hotpot needs 3
  // days' notice. CS links (drafts) are exempt — staff may issue one
  // before the customer has decided, or closer to the date by arrangement.
  const hotpotEquiv = adultEquivalent(adultCount, childCount);
  const requestedAddOns = draftId
    ? (rest.addOns || [])
    : normalizeHotpotAddOns(finalizeHotpotAddOns(validateAddOns(rest.addOns || [], rest.packageSlug)), hotpotEquiv);
  // Each add-on keeps the unit price it is sold at (AddOnOptions.unitPrice)
  // so a later price change in 附加服務管理 does not re-price this booking.
  // Package add-ons are priced by the package, not the catalog.
  // Customer self-bookings cannot include an add-on staff have switched
  // off or limited to other branches (the form hides it; this stops a
  // hand-built request). CS links are staff decisions and are exempt.
  if (!draftId && !rest.packageSlug) {
    const blocked = requestedAddOns.find((a: { id: string }) => addOnBlockedBySettings(a.id, venue.id));
    if (blocked) return NextResponse.json({ error: 'ADDON_UNAVAILABLE', addOnId: blocked.id }, { status: 400 });
  }
  // 到會 is priced for the DELIVERY date (按送貨日期折扣) — never from a total the client sends.
  const addOns = rest.packageSlug ? requestedAddOns : stampAddOnPrices(requestedAddOns, venue, null, String(date));
  if (!draftId && !rest.packageSlug) {
    const hotpotError = hotpotSelectionError(addOns, hotpotEquiv);
    if (hotpotError) throw new BookingInputError(hotpotError);
    if (addOns.some((a: { id: string }) => isHotpotAddOn(a.id)) && hotpotTooLate(String(date))) {
      throw new BookingInputError('HOTPOT_LEAD_TIME');
    }
  }
  // 特別日子 (peak day) rule — surcharge + raised minimums per date/branch;
  // forceWeekendRate charges a weekday at the weekend tier.
  const peakCfgForDate = await getPeakDayAdmin(date as string);
  const peakRule = resolvePeakRule(peakCfgForDate, venueId);
  // 上環全場優先: while active, Room A / B reject separate CUSTOMER
  // bookings for the date (admin links/direct are exempt, same policy
  // as the minimum floors).
  if (!draftId && swSplitBlocked(peakCfgForDate, venueId)) {
    return NextResponse.json({ error: 'SW_FULL_FLOOR_FIRST' }, { status: 400 });
  }
  const isWeekend = serverIsWeekend(date as string) || peakRule?.forceWeekendRate === true;
  const interval = bookingInterval(date, startTime, endTime, endDate);
  if (interval.startMs <= Date.now()) throw new BookingInputError('DATE_IN_PAST');
  const hours = interval.hours;
  const isPackage = !!rest.packageSlug;
  let sanitizedPricing = draftId ? rest.pricing : undefined;
  if (isPackage && !draftId) {
    if (guestCount < (peakRule?.minHeadcount || 0)) throw new BookingInputError('PEAK_MIN_GUESTS');
    sanitizedPricing = pricePackage({ packageSlug: rest.packageSlug, venueId, date, startTime, endTime, endDate, guestCount, addOns }, peakRule?.surchargePerHead || 0);
  }
  let promoDiscount = 0;
  let promoFreeDrinksCost = 0;
  let promoCode: string | null = null;
  let promoCodeId: string | null = null;

  // Admin-issued links (claimed drafts) are CS-negotiated deals: they
  // BYPASS all minimum-guest/hour floors, and any surcharge adjustment
  // the CS made is read from the DRAFT doc (authoritative, not the
  // client body). Blocking a customer paying a CS link with
  // PEAK_MIN_GUESTS was a bug (Heidi 2026-09-15).
  const isAdminLink = !!draftId;
  let draftSurchargeOverride: number | null = null;   // legacy TOTAL
  let draftPerHeadOverride: number | null = null;     // per-head rate (2026-11-30+)
  if (isAdminLink) {
    try {
      const dSnap = await adminDb.collection('booking_drafts').doc(String(draftId)).get();
      const dd = dSnap.data() || {};
      if (typeof dd.peakSurchargePerHeadOverride === 'number') draftPerHeadOverride = Math.max(0, dd.peakSurchargePerHeadOverride);
      else if (typeof dd.peakSurchargeOverride === 'number') draftSurchargeOverride = Math.max(0, dd.peakSurchargeOverride);
    } catch { /* draft unreadable — fall back to rule surcharge */ }
  }

  if (!isPackage && !draftId) {
    // Peak floors are hard rules for customer self-bookings only.
    if (!isAdminLink) {
      const tierKey = isWeekend ? 'weekend' : 'weekday';
      const equivForMin = adultEquivalent(Math.max(0, guestCount - childCount), childCount);
      if (equivForMin < effectiveMinGuests(venue.minGuests[tierKey], peakRule)) {
        return NextResponse.json({ error: 'PEAK_MIN_GUESTS', min: effectiveMinGuests(venue.minGuests[tierKey], peakRule) }, { status: 400 });
      }
      if (hours < effectiveMinHours(venue.minHours[tierKey], peakRule)) {
        return NextResponse.json({ error: 'PEAK_MIN_HOURS', min: effectiveMinHours(venue.minHours[tierKey], peakRule) }, { status: 400 });
      }
    }
    const computed = calculatePricing(venue, isWeekend, hours, guestCount, addOns, childCount, peakRule?.surchargePerHead || 0,
      peakSurchargeOverrideOf({ peakSurchargeOverride: draftSurchargeOverride, peakSurchargePerHeadOverride: draftPerHeadOverride }), undefined, String(date));
    sanitizedPricing = {
      baseCharge: computed.baseCharge,
      addOnTotal: computed.addOnTotal,
      subtotal: computed.subtotal,   // GROSS (pre-promo)
      securityDeposit: computed.securityDeposit,
      deposit: computed.deposit,     // recomputed below with promo/points
    };
  }

  // Revalidate standard and package promos using the server-computed price.
  // Scope/window/minimum checks and usage limits are checked before storage.
  if (rest.promoCodeId && !draftId) {
    try {
      const pcSnap = await adminDb.collection('promo_codes').doc(String(rest.promoCodeId)).get();
      if (pcSnap.exists) {
        const pc = { id: pcSnap.id, ...pcSnap.data() } as PromoCode;
        if (promoEligibilityReason(pc, {venueId,date,endDate,packageSlug:rest.packageSlug})) throw new BookingInputError('PROMO_NOT_APPLICABLE');
        const equiv = adultEquivalent(Math.max(0, guestCount - childCount), childCount);
        const drinksCost = isPackage || venueDrinksIncluded(venue, venueId) || !addOns.some((a: { id: string }) => a.id === 'drinks') ? 0 : Math.round(25 * equiv);
        const d = calcPromoDiscount(pc, { subtotal: sanitizedPricing.subtotal, baseCharge: sanitizedPricing.baseCharge, adultEquiv: equiv, drinksCost, venueId, date, endDate, packageSlug: rest.packageSlug });
        const withinTotal = pc.totalUsageLimit == null || pc.totalUsageCount < pc.totalUsageLimit;
        let withinUser = true;
        if (pc.perUserLimit != null) {
          const usage = await adminDb.collection('bookings').where('userId', '==', uid).get();
          withinUser = usage.docs.filter(doc => doc.data().promoCodeId === pc.id && doc.data().promoRedeemedAt).length < pc.perUserLimit;
        }
        if (d && d.amount > 0 && pc.enabled !== false && withinTotal && withinUser) {
          promoDiscount = Math.min(d.amount, sanitizedPricing.subtotal);
          promoFreeDrinksCost = d.freeDrinks ? drinksCost : 0;
          promoCode = pc.code;
          promoCodeId = pc.id;
        }
      }
    } catch (err) {
      if (err instanceof BookingInputError) throw err;
      console.warn('[bookings/create] promo revalidation failed, dropping promo:', err);
    }
  }

  // Staff-granted 折扣優惠 — only a CS link (the staff-written draft doc)
  // can carry one; a customer self-booking never does.
  let adminDiscount: ReturnType<typeof sanitizeAdminDiscount> = null;
  if (draftId) {
    adminDiscount = sanitizeAdminDiscount(rest.adminDiscount);
    promoDiscount = finiteNumber(rest.promoDiscount || 0);
    promoFreeDrinksCost = finiteNumber(rest.promoFreeDrinksCost || 0);
    promoCode = rest.promoCode || null;
    promoCodeId = rest.promoCodeId || null;
    if (promoCodeId) {
      const pc = await adminDb.collection('promo_codes').doc(promoCodeId).get();
      if (!pc.exists || promoEligibilityReason(pc.data() as PromoCode, {venueId,date,endDate,packageSlug:rest.packageSlug})) throw new BookingInputError('PROMO_NOT_APPLICABLE');
    }
    if (!sanitizedPricing) throw new BookingInputError('INVALID_DRAFT_PRICE');
    for (const key of ['baseCharge', 'addOnTotal', 'subtotal', 'securityDeposit', 'deposit']) finiteNumber(sanitizedPricing[key]);
  }

  // Clamp points redemption to the user's actual balance (a tamperer
  // can't claim more than they hold to shrink the charge to $1).
  let pointsUsed = Math.floor(finiteNumber(rest.pointsUsed ?? 0) / 100) * 100;
  if (pointsUsed > 0) {
    try {
      const uSnap = await adminDb.collection('users').doc(uid).get();
      const bal = (uSnap.data() as { loyaltyPoints?: number } | undefined)?.loyaltyPoints || 0;
      pointsUsed = Math.min(pointsUsed, bal);
    } catch { pointsUsed = 0; }
  }
  // 100 loyalty points = HK$1 (POINTS_PER_HKD). pointsUsed is in POINTS;
  // pointsDiscount is the HK$ value. The old `= pointsUsed` treated 1pt=$1,
  // storing a 100× discount (1,500 pts showed −$1,500 instead of −$15).
  let pointsDiscount = pointsUsed / 100;

  // Deposit + balanceDue, matching the confirm/payment pages exactly so
  // nothing drifts. Points do NOT reduce the stored deposit/balance — they
  // reduce only what the customer pays UPFRONT (kpay/checkout charges
  // pricing.deposit − pointsDiscount). The remaining balance is
  // grandTotal(excl. points) − deposit; the KPay webhook reconciles the
  // points against the smaller payment amount so the two agree.
  const addOnTotal = Number(sanitizedPricing?.addOnTotal) || 0;
  const securityDeposit = Number(sanitizedPricing?.securityDeposit) || 0;
  // PACKAGE bookings: the stored subtotal (flat package price + extras)
  // is authoritative — deriving it from baseCharge + addOnTotal is WRONG
  // because package drafts carry the per-head calculatePricing artifact
  // in baseCharge (#2026-09-27 CWB: $6,800+$500 package rebuilt as
  // 15×$50×3h+$500 = $2,750 and the customer underpaid by $4,550).
  const storedSubtotal = Number(sanitizedPricing?.subtotal) || 0;
  const grossSubtotal = isPackage && storedSubtotal > 0
    ? storedSubtotal
    : (Number(sanitizedPricing?.baseCharge) || 0) + addOnTotal;
  // Keep baseCharge display-consistent: for packages it's the flat
  // package portion (subtotal − add-ons), never the per-head figure.
  const baseCharge = isPackage
    ? Math.max(0, grossSubtotal - addOnTotal)
    : Number(sanitizedPricing?.baseCharge) || 0;
  // 折扣優惠 is deducted like the promo (bookingMoney.netConsumption) so
  // the upfront deposit the link charges already reflects the deal.
  const adminDiscountHkd = adminDiscountAmount({ pricing: { baseCharge, addOnTotal, subtotal: grossSubtotal }, adminDiscount });
  const grandTotalForDeposit = Math.max(0, grossSubtotal - promoDiscount - adminDiscountHkd) + securityDeposit;
  const deposit = calculateDeposit(grandTotalForDeposit, date as string);
  pointsDiscount = Math.min(Math.floor(pointsUsed / 100), Math.max(0, Math.floor(deposit - 1)), Math.max(0, Math.floor(grossSubtotal - promoDiscount - adminDiscountHkd)));
  pointsUsed = pointsDiscount * 100;
  const balanceDue = Math.max(0, grandTotalForDeposit - deposit);
  sanitizedPricing = {
    baseCharge, addOnTotal, subtotal: grossSubtotal, securityDeposit, deposit,
  };

  const overnight = !!endDate && endDate !== date;
  const resolvedEndDate = overnight ? (endDate as string) : date;

  // Cleaning buffer: 1 hour after end time. Capped at 23:59.
  const [endH, endM] = (endTime as string).split(':').map(Number);
  const bufferEndH = endH + 1;
  const bufferEnd = bufferEndH >= 24
    ? '23:59'
    : `${String(bufferEndH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

  const sharedVenues = await venuesSharingSpaceServer(venueId);
  // Space-group venues contend on one lock doc (dynamic 上環-style groups).
  const lockKey = venue?.spaceGroup ?? physicalSpaceLockKey(venueId);

  // Early setup access (提早入場佈置) — locks N hours BEFORE startTime.
  // The window is conflict-checked like the booking itself, so it also
  // collides with the previous booking's 1-hr cleaning buffer (i.e. the
  // previous booking must end ≥ setup hours + 1 hr before this start).
  const earlySetupHours = Math.max(0, Math.min(3,
    Math.floor(addOns.find((a: { id: string; quantity: number }) => a.id === 'early-setup')?.quantity || 0)));
  const setupStart = earlySetupHours > 0 ? subtractHours(startTime as string, earlySetupHours) : null;
  if (earlySetupHours > 0 && toMin(startTime) - earlySetupHours * 60 < 0) {
    return NextResponse.json({ error: 'EARLY_SETUP_BEFORE_DAY' }, { status: 400 });
  }

  // Time windows to check for conflicts (each window belongs to one calendar date).
  const checkWindows = overnight
    ? [
        { date: date as string, start: toMin(startTime), end: 24 * 60 },
        { date: resolvedEndDate, start: 0, end: toMin(endTime) },
      ]
    : [{ date: date as string, start: toMin(startTime), end: toMin(endTime) }];
  if (setupStart) {
    checkWindows.push({ date: date as string, start: toMin(setupStart), end: toMin(startTime) });
  }
  // The booking's own 60-minute cleaning buffer must be free as well — the
  // next booking's start may not fall inside it (site review #15; only the
  // browser checked this before).
  checkWindows.push({ date: resolvedEndDate, start: toMin(endTime), end: toMin(bufferEnd) });

  // Dates that need the lock touched (covers overnight Day 2 as well).
  const lockDates = resolvedEndDate !== date
    ? [date as string, resolvedEndDate]
    : [date as string];

  try {
    let bookingId!: string;

    await adminDb.runTransaction(async (t) => {
      // ── 1. Lock documents ──────────────────────────────────────────────
      // Reading these forces transaction contention: if two concurrent
      // requests for the same physical space + date both reach this point,
      // only one can commit; the other retries. On retry it will find the
      // blocked_slots written by the winner and throw SLOT_CONFLICT below.
      const lockRefs = lockDates.map((d) =>
        adminDb.collection('_venue_booking_locks').doc(`${lockKey}_${d}`)
      );
      await Promise.all(lockRefs.map((r) => t.get(r)));

      // ── 2. Read existing blocked_slots ────────────────────────────────
      const blockedDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
      for (const vid of sharedVenues) {
        for (const d of lockDates) {
          const snap = await t.get(
            adminDb.collection('blocked_slots')
              .where('venueId', '==', vid)
              .where('date', '==', d)
          );
          blockedDocs.push(...snap.docs);
        }
      }

      // ── 3. Optionally read booking draft (must come before any writes) ─
      let draftRef: FirebaseFirestore.DocumentReference | null = null;
      if (draftId) {
        draftRef = adminDb.collection('booking_drafts').doc(draftId as string);
        const draftSnap = await t.get(draftRef);
        if (!draftSnap.exists) throw new Error('DRAFT_NOT_FOUND');
        const draft = draftSnap.data() as { status: string; claimedBy: string | null };
        if (draft.status !== 'pending' || draft.claimedBy) throw new Error('DRAFT_CLAIMED');
        if (!draftVersion || !draftSnap.updateTime?.isEqual(draftVersion)) throw new Error('DRAFT_CLAIMED');
        if (draftSnap.data()?.expiresAt?.toMillis() <= Date.now()) throw new Error('DRAFT_CLAIMED');
      }

      // ── 4. Conflict check ──────────────────────────────────────────────
      for (const w of checkWindows) {
        for (const docSnap of blockedDocs) {
          const bData = docSnap.data() as { date: string; startTime: string; endTime: string; isTest?: boolean };
          // Test bookings never occupy real timeslots on production.
          if (bData.isTest && process.env.VERCEL_ENV === 'production') continue;
          if (bData.date !== w.date) continue;
          const bStart = toMin(bData.startTime);
          const bEnd = toMin(bData.endTime);
          if (w.start < bEnd && bStart < w.end) {
            throw new Error('SLOT_CONFLICT');
          }
        }
      }

      // ── 4b. Conflict check against the BOOKINGS themselves ───────────
      // blocked_slots can be missing or hidden (CWB 2026-10-31 was sold
      // twice that way), so the paid bookings are the final authority.
      const candidateDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
      for (const vid of sharedVenues) {
        for (const d of lockDates) {
          for (const field of ['date', 'endDate'] as const) {
            const snap = await t.get(adminDb.collection('bookings').where('venueId', '==', vid).where(field, '==', d));
            candidateDocs.push(...snap.docs);
          }
        }
      }
      const requestedWindows: OverlapWindow[] = overnight
        ? [{ date: date as string, startTime, endTime: '23:59' }, { date: resolvedEndDate, startTime: '00:00', endTime }]
        : [{ date: date as string, startTime, endTime }];
      if (setupStart) requestedWindows.push({ date: date as string, startTime: setupStart, endTime: startTime });
      requestedWindows.push({ date: resolvedEndDate, startTime: endTime, endTime: bufferEnd });
      const seen = new Set<string>();
      const clashes = overlappingBookings(requestedWindows,
        candidateDocs.filter((d) => !seen.has(d.id) && seen.add(d.id)).map((d) => ({ id: d.id, ...(d.data() as Omit<OverlapBooking, 'id'>) })),
        { production: process.env.VERCEL_ENV === 'production' });
      if (clashes.length) {
        console.warn('[bookings/create] booking overlap without blocked_slots', { venueId, date, clashes: clashes.map((c) => c.id) });
        throw new Error('SLOT_CONFLICT');
      }

      // ── 5. Create booking document ────────────────────────────────────
      const bookingRef = adminDb.collection('bookings').doc();
      bookingId = bookingRef.id;
      // WHITELIST — persist only trusted/server-derived fields. Never
      // spread ...rest (that let a client set status/payments/balanceDue).
      const pendingExpiresAt = Date.now() + 30 * 60 * 1000;
      t.create(bookingRef, {
        // Any booking created OUTSIDE the production deployment (preview
        // test site, localhost) is by definition a test booking — both
        // environments share one Firestore, and unflagged test bookings
        // polluted the Aug-2026 sales record. VERCEL_ENV is 'production'
        // only on the real spacohk.com deployment. Admin can still
        // un-flag via the 🧪 toggle if ever needed.
        ...(process.env.VERCEL_ENV !== 'production' ? { isTest: true } : {}),
        userId: uid,                    // forced from the verified token
        venueId,
        branchSlug: venue.slug,
        date,
        startTime,
        endTime,
        ...(overnight ? { endDate } : {}),
        ...(draftId ? { draftId } : {}),
        hours,
        guestCount,
        adultCount,
        childCount,
        isWeekend,
        addOns,
        hasBYOFood: !!rest.hasBYOFood,
        ...(earlySetupHours > 0 ? { earlySetupHours } : {}),
        pricing: sanitizedPricing,      // server-recomputed
        ...(draftSurchargeOverride !== null ? { peakSurchargeOverride: draftSurchargeOverride } : {}),
        ...(draftPerHeadOverride !== null ? { peakSurchargePerHeadOverride: draftPerHeadOverride } : {}),
        // The $/位 特別日子附加費 in force today, locked onto the booking: a
        // later change to this date's setting is for new bookings only.
        peakSurchargePerHeadApplied: peakRule?.surchargePerHead || 0,
        status: 'awaiting_payment',     // forced — never client 'confirmed'
        paymentMethod: rest.paymentMethod ?? null,
        receiptUrl: null,
        refundDetails: rest.refundDetails ?? null,
        balanceDue,                     // server-derived
        payments: [],                   // never trust client-supplied payments
        pendingExpiresAt,
        depositRefund: null,
        whatsappPhone: rest.whatsappPhone ?? null,
        // The name CS typed on the booking link (from the staff-issued
        // draft, never the client) — otherwise it was lost on claim and
        // staff saw 「訪客」 for a member whose profile has no name.
        ...(draftId && typeof rest.customerName === 'string' && rest.customerName.trim()
          ? { customerName: rest.customerName.trim().slice(0, 200) } : {}),
        ...(promoCode ? { promoCode } : {}),
        ...(promoCodeId ? { promoCodeId } : {}),
        ...(promoDiscount > 0 ? { promoDiscount } : {}),
        ...(promoFreeDrinksCost > 0 ? { promoFreeDrinksCost } : {}),
        ...(adminDiscount ? { adminDiscount } : {}),
        ...(pointsUsed > 0 ? { pointsUsed, pointsDiscount } : {}),
        ...(rest.marketingChannel ? { marketingChannel: rest.marketingChannel } : {}),
        ...(rest.marketingChannelLabel ? { marketingChannelLabel: rest.marketingChannelLabel } : {}),
        ...(rest.marketingChannelOther ? { marketingChannelOther: rest.marketingChannelOther } : {}),
        ...(rest.packageSlug ? { packageSlug: rest.packageSlug } : {}),
        ...(isCommercial ? { isCommercial: true } : {}),
        ...(typeof rest.visitorId === 'string' && rest.visitorId
          ? { visitorId: String(rest.visitorId).slice(0, 64) } : {}),
        ...(typeof rest.firstTouchSource === 'string' && rest.firstTouchSource
          ? { firstTouchSource: String(rest.firstTouchSource).slice(0, 32) } : {}),
        ...(rest.decorationStyle ? { decorationStyle: rest.decorationStyle } : {}),
        ...(rest.balanceDueDate ? { balanceDueDate: rest.balanceDueDate } : {}),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      // ── 6. Create blocked_slots ────────────────────────────────────────
      // Test bookings' slots carry isTest so PRODUCTION conflict checks
      // and calendars can ignore them (test site still honours them).
      const slotTestStamp = process.env.VERCEL_ENV !== 'production' ? { isTest: true } : {};
      const addSlot = (data: Record<string, unknown>) =>
        t.create(adminDb.collection('blocked_slots').doc(), { ...data, ...slotTestStamp });

      if (overnight) {
        addSlot({ venueId, date, startTime, endTime: '23:59', reason: 'booking', bookingId });
        addSlot({ venueId, date: resolvedEndDate, startTime: '00:00', endTime, reason: 'booking', bookingId });
        addSlot({ venueId, date: resolvedEndDate, startTime: endTime, endTime: bufferEnd, reason: 'cleaning', bookingId });
      } else {
        addSlot({ venueId, date, startTime, endTime, reason: 'booking', bookingId });
        addSlot({ venueId, date, startTime: endTime, endTime: bufferEnd, reason: 'cleaning', bookingId });
      }
      // Early setup window — locked before the booking start with its
      // own labelled slot (提早入場佈置) so the calendar shows it.
      if (setupStart) {
        addSlot({ venueId, date, startTime: setupStart, endTime: startTime, reason: 'setup', bookingId });
      }

      // ── 7. Mark booking draft as claimed ──────────────────────────────
      if (draftRef) {
        t.update(draftRef, {
          claimedBy: uid,
          claimedAt: FieldValue.serverTimestamp(),
          bookingId,
          status: 'claimed',
        });
      }

      // ── 8. Touch lock documents ────────────────────────────────────────
      // Writing to the lock documents after reads ensures any concurrent
      // transaction that read the same lock will be forced to retry.
      for (const r of lockRefs) {
        t.set(r, { lastBookingAt: FieldValue.serverTimestamp() }, { merge: true });
      }
    });

    // Best-effort: sync phone number back to user profile (non-fatal).
    if (rest.whatsappPhone) {
      adminDb.collection('users').doc(uid)
        .update({ phone: rest.whatsappPhone })
        .catch(() => {});
    }

    return NextResponse.json({ bookingId });

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'SLOT_CONFLICT') {
      return NextResponse.json({ error: 'SLOT_CONFLICT' }, { status: 409 });
    }
    if (msg === 'DRAFT_CLAIMED') {
      return NextResponse.json({ error: 'DRAFT_CLAIMED' }, { status: 409 });
    }
    if (msg === 'DRAFT_NOT_FOUND') {
      return NextResponse.json({ error: 'DRAFT_NOT_FOUND' }, { status: 404 });
    }
    console.error('[/api/bookings/create]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
  } catch (err) {
    if (err instanceof BookingInputError || err instanceof SyntaxError) return NextResponse.json({ error: err.message }, { status: 400 });
    console.error('[bookings/create] failed', err);
    return NextResponse.json({ error: 'CREATE_FAILED' }, { status: 500 });
  }
}
