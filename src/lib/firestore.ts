import { promoEligibilityReason } from './promoEligibility';
import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  arrayUnion,
} from 'firebase/firestore';
import { db } from './firebase';
import { adminApiFetch } from './adminApiFetch';
import { BookingRecord, BlockedSlot, BusinessDocument, DocumentType, DocumentRevision, CalendarEvent, AddOnOptions, PromoCode } from '@/types';
import { venuesSharingSpace, getVenueById } from './venues';
import { loadAllVenues, conflictIdsFor } from './venueRegistry';
import { calculatePricing, peakSurchargeLockOf, calculateDeposit, fixedRentOf, venueDrinksIncluded, stampAddOnPrices,
} from './pricing';
import { getPeakDay } from './peakDays';
import { adminDiscountAmount, computeBalanceDue } from '@/lib/bookingMoney';
import { resolvePeakRule } from './peakDayRules';
import { calcPromoDiscount } from './promoCodes';
import { getHoliday } from './hkHolidays';
import { editStaysWithinReservation } from './bookingOverlap';

// ============ BOOKINGS ============

export async function createBooking(data: Omit<BookingRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<string> {
  const res = await adminApiFetch('/api/bookings/create', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || 'CREATE_FAILED');
  return result.bookingId;
}

export async function getBooking(id: string): Promise<BookingRecord | null> {
  const snap = await getDoc(doc(db, 'bookings', id));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() } as BookingRecord;
}

export async function getUserBookings(userId: string): Promise<BookingRecord[]> {
  // Sort client-side to avoid requiring a (userId, createdAt) composite index.
  const q = query(
    collection(db, 'bookings'),
    where('userId', '==', userId)
  );
  const snap = await getDocs(q);
  const items = snap.docs.map((d) => ({ id: d.id, ...d.data() } as BookingRecord));
  return items.sort((a, b) => {
    const ta = (a.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0;
    const tb = (b.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0;
    return tb - ta;
  });
}

/**
 * TRUE first-booking test — Heidi's rule (2026-09): a customer counts as
 * first-time until they have at least one SUCCESSFUL booking, i.e. one
 * that was actually paid (any logged payment, or a status that only a
 * payment can produce). Registering an account, clicking booking links,
 * or letting an unpaid claim expire does NOT make someone a repeat
 * customer. The old check keyed on profile.firstBookingChannel, which
 * gets stamped at the CONFIRM step — before payment — so an abandoned
 * first attempt permanently mislabelled the customer as 老會員 and the
 * marketing-channel question was never asked again.
 */
export async function hasSuccessfulBooking(userId: string): Promise<boolean> {
  const q = query(collection(db, 'bookings'), where('userId', '==', userId));
  const snap = await getDocs(q);
  return snap.docs.some((d) => {
    const b = d.data() as { status?: string; payments?: unknown[] };
    if ((b.payments?.length ?? 0) > 0) return true;
    return b.status === 'confirmed' || b.status === 'completed';
  });
}

export async function getAllBookings(status?: string): Promise<BookingRecord[]> {
  // We sort client-side so a (status, createdAt) composite index is never
  // required. Without this, hitting any sub-page that filters by status
  // would silently fail when the index is missing.
  const q = status
    ? query(collection(db, 'bookings'), where('status', '==', status))
    : query(collection(db, 'bookings'), orderBy('createdAt', 'desc'));
  const snap = await getDocs(q);
  const items = snap.docs.map((d) => ({ id: d.id, ...d.data() } as BookingRecord));
  if (status) {
    items.sort((a, b) => {
      const ta = (a.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0;
      const tb = (b.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0;
      return tb - ta;
    });
  }
  return items;
}

export async function updateBookingStatus(id: string, status: string) {
  await updateDoc(doc(db, 'bookings', id), {
    status,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Attach a member account to a guest booking (admin-created rows carry
 * userId null). Firestore rules only let `request.auth.uid == userId`
 * read a booking, so until this is set the customer-facing pay-balance
 * link fails with permission-denied for every account (Heidi 2026-11-19,
 * #UhniHC6z Wan Chai). Refuses to re-point a booking that already has an
 * owner — that would silently move it out of another member's history.
 */
export async function linkBookingToMember(bookingId: string, uid: string, staffUid?: string) {
  const ref = doc(db, 'bookings', bookingId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('booking_not_found');
  const current = (snap.data() as { userId?: string | null }).userId;
  if (current) throw new Error('already_linked');
  await updateDoc(ref, {
    userId: uid,
    memberLinkedAt: serverTimestamp(),
    memberLinkedBy: staffUid || null,
    updatedAt: serverTimestamp(),
  });
}

/** Admin updates a member's phone — writes to the user profile AND
 *  cascades to every booking's whatsappPhone so the bookings list /
 *  detail / pay-balance flow all show the corrected number.
 *  Returns the number of bookings updated. */
export async function updateMemberPhoneEverywhere(
  userId: string,
  newPhone: string,
): Promise<number> {
  const trimmed = newPhone.trim();
  await updateDoc(doc(db, 'users', userId), { phone: trimmed });
  // Cascade to all bookings owned by this user. Pre-existing
  // whatsappPhone values (even mismatched ones) are overwritten —
  // admin's correction wins.
  const q = query(collection(db, 'bookings'), where('userId', '==', userId));
  const snap = await getDocs(q);
  let count = 0;
  for (const docSnap of snap.docs) {
    await updateDoc(docSnap.ref, {
      whatsappPhone: trimmed,
      updatedAt: serverTimestamp(),
    });
    count++;
  }
  return count;
}

/** Admin/CS: edit a booking's date / time / guest count. Updates the
 *  blocked_slots that were created for the booking so the schedule stays
 *  consistent. Caller must validate availability before invoking.
 *
 *  Cross-midnight support: when `endDate` is set and differs from `date`,
 *  two booking blocks are created (date → 23:59 + endDate 00:00 → endTime).
 *  Cleaning buffer (1hr) is placed after the actual end on whichever day
 *  the booking concludes. */
/**
 * Throws a SLOT_CONFLICT error (so the admin UI can show a red warning)
 * if any existing blocked_slot on the target venue (or any venue sharing
 * the same physical space) overlaps the proposed time window — EXCLUDING
 * blocks owned by `excludeBookingId` itself, so editing a booking's own
 * time doesn't fight with its own slots.
 *
 * Used by updateBookingDateTime when admin is changing the venue on a
 * booking (e.g. moving a customer from CWB to TST due to a leak / clash).
 */
async function assertNoSlotConflict(opts: {
  venueId: string;
  date: string;
  endDate?: string;
  startTime: string;
  endTime: string;
  excludeBookingId: string;
  /** Also skip blocked_slots whose googleEventId matches — when SPACO
   *  pushes a booking to gcal, the SW calendar sync writes 3 phantom
   *  slots back (sw-a + sw-b + sw-ab) with bookingId=null, so we can't
   *  exclude them via bookingId alone. */
  excludeGoogleEventId?: string;
}): Promise<void> {
  const startMin = (h: string) => {
    const [hh, mm] = h.split(':').map(Number);
    return hh * 60 + (mm || 0);
  };
  const overnight = !!opts.endDate && opts.endDate !== opts.date;
  const windows = overnight
    ? [
        { date: opts.date, start: startMin(opts.startTime), end: 24 * 60 },
        { date: opts.endDate as string, start: 0, end: startMin(opts.endTime) },
      ]
    : [{ date: opts.date, start: startMin(opts.startTime), end: startMin(opts.endTime) }];

  // Registry-aware shared-space expansion (falls back to the static
  // map inside conflictIdsFor when the venue isn't in the registry).
  let sharedIds: string[];
  try {
    sharedIds = conflictIdsFor(opts.venueId, await loadAllVenues());
  } catch {
    sharedIds = venuesSharingSpace(opts.venueId);
  }
  for (const vid of sharedIds) {
    for (const w of windows) {
      const snap = await getDocs(query(
        collection(db, 'blocked_slots'),
        where('venueId', '==', vid),
        where('date', '==', w.date),
      ));
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as {
          bookingId?: string;
          startTime: string;
          endTime: string;
          googleEventId?: string;
          isTest?: boolean;
        };
        // 🧪 test bookings never block real slots on production — same
        // rule as the server-side conflict checks (Heidi 2026-09-15;
        // this path missing the skip made admin saves fail on phantom
        // test-slot overlaps).
        if (data.isTest && typeof window !== 'undefined'
          && ['spacohk.com', 'www.spacohk.com'].includes(window.location.hostname)) continue;
        if (data.bookingId === opts.excludeBookingId) continue;
        if (opts.excludeGoogleEventId && data.googleEventId === opts.excludeGoogleEventId) continue;
        const bStart = startMin(data.startTime);
        const bEnd = startMin(data.endTime);
        if (w.start < bEnd && bStart < w.end) {
          // Include conflicting bookingId in the message so the admin UI
          // can render a "已被預訂 #abc123" hint.
          const ref = data.bookingId ? ` #${data.bookingId.slice(0, 8)}` : '';
          throw new Error(`SLOT_CONFLICT:${vid}${ref}`);
        }
      }
    }
  }
}

export async function updateBookingDateTime(
  bookingId: string,
  next: {
    date: string;
    startTime: string;
    endTime: string;
    endDate?: string;
    guestCount?: number;
    /** Adult / child split. When present, used for both per-head pricing
     *  recompute and to update the stored counts (children at 0.5 rate). */
    adultCount?: number;
    childCount?: number;
    /** Optional venue change — when present and different from the
     *  booking's current venueId, blocked_slots are migrated to the new
     *  venue (and its shared-space siblings) after a conflict check
     *  against the new venue's existing blocks. googleEventId is cleared
     *  on venue change so the followup route can create a fresh event
     *  on the new venue's calendar. */
    venueId?: string;
    branchSlug?: string;
    /** Replacement add-ons list. When provided, pricing.* fields are
     *  recomputed via calculatePricing() and balanceDue is adjusted to
     *  reflect the difference against what the customer has already paid
     *  — so admin can add a BBQ package after the customer already paid
     *  the original deposit and the booking now correctly shows an
     *  outstanding balance. */
    addOns?: { id: string; quantity: number; options?: AddOnOptions }[];
    hasBYOFood?: boolean;
    /** Manual override for pricing.securityDeposit (HK$). Takes
     *  precedence over both the auto-tier formula AND the sticky-
     *  preserve fallback. Use when admin wants to (a) bump deposit
     *  because add-ons crossed a tier threshold and the customer
     *  agreed to pay more refundable, or (b) repair a booking whose
     *  deposit was auto-bumped before the sticky rule shipped. Pass
     *  the desired final securityDeposit amount, NOT a delta. */
    securityDepositOverride?: number;
    /** Manual override for the consumption subtotal (HK$). Bypasses
     *  the calculatePricing() formula entirely. Use when the venue
     *  formula doesn't match what the customer was actually charged
     *  (e.g. legacy data corruption, manual price agreement, or a
     *  promo applied off-system). Affects loyalty-point credit,
     *  receipt totals, and balanceDue math. */
    subtotalOverride?: number;
  }
) {
  const bookingRef = doc(db, 'bookings', bookingId);
  const bookingSnap = await getDoc(bookingRef);
  if (!bookingSnap.exists()) throw new Error('Booking not found');
  const booking = bookingSnap.data() as BookingRecord;

  const endDate = next.endDate && next.endDate !== next.date ? next.endDate : next.date;
  const overnight = endDate !== next.date;
  const targetVenueId = next.venueId || booking.venueId;
  const venueChanged = next.venueId !== undefined && next.venueId !== booking.venueId;
  // Venue for the pricing recompute — REGISTRY FIRST. Spaces created in
  // 分店管理 (HART rooms) exist only in the Firestore `venues` collection;
  // the static array is the pre-registry seed. Looking up the static list
  // alone (as this function did until 2026-11-06) returned undefined for
  // those bookings and the whole pricing block below was skipped without
  // any error: the time / add-ons were saved but 場租, 小計 and balanceDue
  // kept the old figures (#x5O1406V 6h → 5h still priced at 6h;
  // #l1qt8Wzv catering added but 小計 / 總額 unchanged). Resolve it before
  // touching any slot so a missing venue fails the save loudly instead.
  const venueForPricing =
    (await loadAllVenues()).find((v) => v.id === targetVenueId) ?? getVenueById(targetVenueId);
  if (!venueForPricing && !booking.packageSlug) {
    throw new Error(`VENUE_NOT_FOUND:${targetVenueId}`);
  }
  // 特別日子附加費 is locked at the rate the booking was made with; when the
  // venue moves, that rate is read back against the ORIGINAL venue.
  const originalVenue = venueChanged
    ? ((await loadAllVenues()).find((v) => v.id === booking.venueId) ?? getVenueById(booking.venueId))
    : venueForPricing;
  if (booking.promoCodeId && (venueChanged || next.date !== booking.date || endDate !== (booking.endDate || booking.date))) {
    const promoSnap = await getDoc(doc(db, 'promo_codes', booking.promoCodeId));
    if (promoSnap.exists() && promoEligibilityReason(promoSnap.data() as PromoCode, {venueId:targetVenueId,date:next.date,endDate,packageSlug:booking.packageSlug})) {
      throw new Error('優惠碼不適用於新日期／分店，請先移除優惠碼再修改。 Promo not valid for the new date/branch.');
    }
  }

  // Early setup access (提早入場佈置) — hours locked BEFORE startTime.
  // Derived from the (new or existing) early-setup add-on quantity so the
  // setup window survives admin edits and is conflict-checked as part of
  // the booking's own window below.
  const effAddOns = next.addOns ?? booking.addOns ?? [];
  const earlySetupHours = Math.max(0, Math.min(3,
    Math.floor(effAddOns.find((a) => a.id === 'early-setup')?.quantity || 0)));
  const toMinLocal = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); };
  const setupStartMin = toMinLocal(next.startTime) - earlySetupHours * 60;
  const setupStart = earlySetupHours > 0 && setupStartMin >= 0
    ? `${String(Math.floor(setupStartMin / 60)).padStart(2, '0')}:${String(setupStartMin % 60).padStart(2, '0')}`
    : null;

  // Conflict check on the TARGET venue (and its shared-space siblings)
  // before touching anything. We do this BEFORE deleting the old slots
  // so a failed conflict check leaves the booking exactly as it was.
  // Pass googleEventId so the booking's own gcal-mirror slots (which
  // gcal-sync writes WITHOUT a bookingId, often for all 3 SW sub-rooms)
  // don't self-conflict against the very booking we're editing.
  // The checked window starts at the setup start (if any) so the setup
  // hours collide with the previous booking's cleaning buffer too.
  //
  // Skipped when the edit stays inside the window this booking already
  // holds on the same venue (shrink, or no time change at all): nothing
  // new can clash, and a Google Calendar mirror slot on the same evening
  // otherwise refused every re-save of a paid booking, including the
  // repricing save with the time unchanged (HART Room B, 2026-11-06).
  const staysWithin = editStaysWithinReservation(
    {
      venueId: booking.venueId, date: booking.date, endDate: booking.endDate,
      startTime: booking.startTime, endTime: booking.endTime,
      earlySetupHours: booking.earlySetupHours
        ?? booking.addOns?.find((a) => a.id === 'early-setup')?.quantity ?? 0,
    },
    { venueId: targetVenueId, date: next.date, endDate, startTime: next.startTime, endTime: next.endTime, earlySetupHours },
  );
  if (!staysWithin) {
    await assertNoSlotConflict({
      venueId: targetVenueId,
      date: next.date,
      endDate: overnight ? endDate : undefined,
      startTime: setupStart ?? next.startTime,
      endTime: next.endTime,
      excludeBookingId: bookingId,
      excludeGoogleEventId: (booking as { googleEventId?: string }).googleEventId,
    });
  }

  const [endH, endM] = next.endTime.split(':').map(Number);
  // Cleaning buffer: 1 hr after end. If end is past 23:00, buffer pushes
  // further forward but stays on endDate (which already handled the
  // midnight crossing).
  const bufferEndH = endH + 1;
  const bufferEnd = bufferEndH >= 24
    ? '23:59'      // cap at end of day; rare and admin can extend manually
    : `${String(bufferEndH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;

  // Replace the blocked_slots tied to this booking. Single venueId per
  // slot (no shared-space expansion) — the conflict-check side already
  // expands via venuesSharingSpace; expanding writes too would create
  // phantom slots that wrongly block sibling venues. See createBooking
  // for the same fix and the Heidi 2026-06 incident notes.
  const blockedSnap = await getDocs(
    query(collection(db, 'blocked_slots'), where('bookingId', '==', bookingId))
  );
  for (const b of blockedSnap.docs) {
    await deleteDoc(b.ref);
  }
  const vid = targetVenueId;
  // Rebuilt slots keep the test stamp (site review 2026-11-13 #14).
  const createBlockedSlot = (data: Omit<BlockedSlot, 'id'>) =>
    createBlockedSlotRaw(booking.isTest ? { ...data, isTest: true } as Omit<BlockedSlot, 'id'> : data);
  if (overnight) {
    // Day 1: from start → 23:59
    await createBlockedSlot({
      venueId: vid, date: next.date,
      startTime: next.startTime, endTime: '23:59',
      reason: 'booking', bookingId,
    });
    // Day 2: 00:00 → end + cleaning
    await createBlockedSlot({
      venueId: vid, date: endDate,
      startTime: '00:00', endTime: next.endTime,
      reason: 'booking', bookingId,
    });
    await createBlockedSlot({
      venueId: vid, date: endDate,
      startTime: next.endTime, endTime: bufferEnd,
      reason: 'cleaning', bookingId,
    });
  } else {
    // Same-day booking — original behaviour
    await createBlockedSlot({
      venueId: vid, date: next.date,
      startTime: next.startTime, endTime: next.endTime,
      reason: 'booking', bookingId,
    });
    await createBlockedSlot({
      venueId: vid, date: next.date,
      startTime: next.endTime, endTime: bufferEnd,
      reason: 'cleaning', bookingId,
    });
  }
  // Early setup window (提早入場佈置) — re-created on every edit so it
  // follows the (possibly moved) start time.
  if (setupStart) {
    await createBlockedSlot({
      venueId: vid, date: next.date,
      startTime: setupStart, endTime: next.startTime,
      reason: 'setup', bookingId,
    });
  }

  // Recompute hours from the actual start/end timestamps so cross-midnight
  // bookings get the right rental duration.
  const startMs = new Date(`${next.date}T${next.startTime}:00+08:00`).getTime();
  const endMs = new Date(`${endDate}T${next.endTime}:00+08:00`).getTime();
  const hours = Math.max(1, Math.round((((endMs - startMs)) / 3600000) * 2) / 2);

  const patch: Record<string, unknown> = {
    date: next.date,
    startTime: next.startTime,
    endTime: next.endTime,
    endDate: overnight ? endDate : null,
    hours,
    updatedAt: serverTimestamp(),
  };
  if (typeof next.guestCount === 'number') patch.guestCount = next.guestCount;
  if (typeof next.adultCount === 'number') patch.adultCount = next.adultCount;
  if (typeof next.childCount === 'number') patch.childCount = next.childCount;
  // Keep adultCount in sync with guestCount when caller only updates
  // guestCount. Otherwise admin bumping pax from 7 → 12 leaves
  // adultCount=7 stale (#jMW2skDl), which downstream
  // breakdown-displayers like "7 adults + 0 kids" render incoherently
  // and the confirm-page promo formula picks the stale adultCount as
  // the basis for free_drinks promo (charging the customer the diff).
  if (typeof next.guestCount === 'number' && typeof next.adultCount !== 'number') {
    const childrenForSync = typeof next.childCount === 'number'
      ? next.childCount
      : (booking.childCount ?? 0);
    patch.adultCount = Math.max(0, next.guestCount - childrenForSync);
  }
  if (typeof next.hasBYOFood === 'boolean') patch.hasBYOFood = next.hasBYOFood;
  if (next.addOns) patch.addOns = next.addOns;
  patch.earlySetupHours = earlySetupHours;
  if (venueChanged) {
    patch.venueId = next.venueId;
    if (next.branchSlug) patch.branchSlug = next.branchSlug;
    // Old Google Calendar event lives on the old venue's calendar — clear
    // the id so the followup route creates a fresh event on the new
    // venue's calendar via pushBookingToCalendar. The orphan on the old
    // calendar should be cleaned up by admin manually (or future cleanup
    // cron) — it's not in our way otherwise.
    patch.googleEventId = null;
  }

  // ── Pricing recompute ─────────────────────────────────────────────
  // When add-ons, guest split, hours, or date change, the per-head rate
  // and add-on totals shift — recompute the full pricing block via the
  // same calculatePricing() the customer flow uses, so the booking
  // reflects what the customer should now owe.
  //
  // We DON'T auto-recompute for package bookings — packages are flat
  // priced and have their own basePax / extraPaxPrice logic that the
  // package booking page handles. Admin can still record a payment
  // top-up via the modal for package-booking adjustments.
  const pricingInputsChanged =
    next.addOns !== undefined
    || typeof next.guestCount === 'number'
    || typeof next.adultCount === 'number'
    || typeof next.childCount === 'number'
    || next.date !== booking.date
    || venueChanged
    || hours !== booking.hours;

  if (pricingInputsChanged && !booking.packageSlug) {
    if (venueForPricing) {
      // Recompute isWeekend from the new date — Fri / Sat / public
      // holiday / eve-of-public-holiday. Matches the rule used in
      // calendar booking forms so admin edits don't drift.
      const day = new Date(next.date).getDay();
      const holiday = getHoliday(next.date);
      const nextDayStr = (() => {
        const d = new Date(`${next.date}T00:00:00`);
        d.setDate(d.getDate() + 1);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${dd}`;
      })();
      const eveHoliday = getHoliday(nextDayStr);
      let isWeekend =
        day === 5
        || day === 6
        || holiday?.type === 'public'
        || eveHoliday?.type === 'public';
      patch.isWeekend = isWeekend;

      const guests = typeof next.guestCount === 'number' ? next.guestCount : booking.guestCount;
      const adults = typeof next.adultCount === 'number'
        ? next.adultCount
        : (booking.adultCount ?? booking.guestCount);
      const children = typeof next.childCount === 'number'
        ? next.childCount
        : (booking.childCount ?? 0);
      // Add-ons keep the unit price they were sold at; anything new gets
      // today's (AddOnOptions.unitPrice). A move to another venue re-prices
      // at that venue.
      const incomingAddOns = next.addOns ?? booking.addOns ?? [];
      const addOns = stampAddOnPrices(
        venueChanged
          ? incomingAddOns.map((a) => {
              if (typeof a.options?.unitPrice !== 'number') return a;
              const options = { ...a.options };
              delete options.unitPrice;
              return { ...a, options };
            })
          : incomingAddOns,
        venueForPricing,
        venueChanged ? null : booking.addOns,
        next.date,
      );
      if (next.addOns) patch.addOns = addOns;
      const peakRule = resolvePeakRule(await getPeakDay(next.date), targetVenueId);
      if (peakRule?.forceWeekendRate && !isWeekend) {
        isWeekend = true;
        patch.isWeekend = true;
      }
      const computed = calculatePricing(
        venueForPricing,
        isWeekend,
        hours,
        guests,
        addOns,
        children,
        peakRule?.surchargePerHead || 0,
        peakSurchargeLockOf(booking, originalVenue),
        // 商業租場: the agreed rent stays; only add-ons follow the formula.
        // (Changing it = editing 消費小計, which folds into baseCharge.)
        fixedRentOf(booking),
        next.date,
      );

      // Preserve any promo discount the customer had applied. We re-apply
      // it on top of the freshly computed subtotal so the customer
      // doesn't lose their discount when admin tweaks an add-on.
      // `subtotalOverride` bypasses the formula entirely — use case:
      // legacy bookings whose stored subtotal got corrupted, or
      // off-system price agreements that the venue × pax × hours
      // formula can't replicate.
      //
      // EXCEPTION — free_drinks promos. These cover the drinks line
      // item exactly ($25 × adultEquiv), so when pax changes the
      // discount amount MUST scale with it. #jMW2skDl: admin bumped 7
      // → 12 pax, drinks recalc'd to $300, but promoDiscount stuck at
      // the original $175 (7-pax worth) → customer charged $125 for
      // what should be "free" drinks. Recompute when free_drinks is in
      // play AND the booking still has drinks in addOns. Other promo
      // types (cash / per_pax / percent) keep the stored value since
      // their amount was already locked when the customer applied.
      let promoDiscount = booking.promoDiscount || 0;
      const isFreeDrinksPromo =
        typeof booking.promoFreeDrinksCost === 'number' && booking.promoFreeDrinksCost > 0;
      const hasDrinksAddOn = (addOns || []).some((a) => a.id === 'drinks');
      // Recompute the promo against the NEW pax / subtotal by reloading the
      // code doc (staff-readable — this runs in the admin UI). per_pax
      // scales with adultEquiv, percent with subtotal, free_drinks with the
      // drinks line; cash stays fixed by its own formula. Previously only
      // free_drinks rescaled, so admin adding 6 pax (#2p8F1WEp, 13 → 19)
      // left a per_pax discount at the 13-pax value. If the code doc is
      // gone or now outside its window (calcPromoDiscount returns null),
      // KEEP the stored discount — the promo was locked in when the
      // customer applied it; the free_drinks fallback below still handles
      // legacy bookings without a promoCodeId.
      let promoRecomputed = false;
      if (promoDiscount > 0 && booking.promoCodeId) {
        try {
          const pcSnap = await getDoc(doc(db, 'promo_codes', booking.promoCodeId));
          if (pcSnap.exists()) {
            const promoAdults = Math.max(0, guests - children);
            const promoAdultEquiv = promoAdults + 0.5 * children;
            const promoDrinksCost = hasDrinksAddOn && !venueDrinksIncluded(venueForPricing, targetVenueId)
              ? Math.round(25 * promoAdultEquiv)
              : 0;
            // Bypass the eligibility gates (enabled / date window / venue
            // scope / minSubtotal) — those were validated when the customer
            // APPLIED the code; a recompute only rescales the amount. A
            // TST50NEW-style limited-window code would otherwise return
            // null after its endDate and the stale amount would stick
            // forever (#2p8F1WEp).
            const pcForRescale = {
              ...(pcSnap.data() as PromoCode), id: pcSnap.id,
              enabled: true, startDate: undefined, endDate: undefined,
              venueIds: undefined, minSubtotal: undefined, excludedDateRanges: undefined, packageScope: 'all', appliesToStandardBookings: true,
            } as PromoCode;
            const d = calcPromoDiscount(
              pcForRescale,
              {
                subtotal: typeof next.subtotalOverride === 'number'
                  ? Math.max(0, next.subtotalOverride)
                  : computed.subtotal,
                baseCharge: computed.baseCharge,
                adultEquiv: promoAdultEquiv,
                drinksCost: promoDrinksCost,
                venueId: targetVenueId,
              },
            );
            if (d) {
              promoDiscount = d.amount;
              patch.promoDiscount = d.amount;
              patch.promoFreeDrinksCost = d.freeDrinks ? promoDrinksCost : 0;
              promoRecomputed = true;
            }
          }
        } catch (err) {
          console.warn('[updateBookingDateTime] promo recompute failed, keeping stored discount:', err);
        }
      }
      if (!promoRecomputed && isFreeDrinksPromo && hasDrinksAddOn) {
        // adultEquiv MUST match pricing.ts adultEquivalent exactly,
        // which derives adults from (guests − childCount) not from the
        // stored booking.adultCount field. Otherwise admin's
        // guestCount-only edit (e.g. #jMW2skDl 12 → 13 pax) computes
        // promo against the STALE adultCount snapshot, giving 12 ×
        // $25 = \$300 promo while drinks line shows 13 × \$25 = \$325
        // — back to the same convention-drift bug.
        const promoAdults = Math.max(0, guests - children);
        const adultEquiv = promoAdults + 0.5 * children;
        const newDrinksCost = venueDrinksIncluded(venueForPricing, targetVenueId)
          ? 0
          : Math.round(25 * adultEquiv);
        promoDiscount = newDrinksCost;
        patch.promoDiscount = newDrinksCost;
        patch.promoFreeDrinksCost = newDrinksCost;
      } else if (!promoRecomputed && isFreeDrinksPromo && !hasDrinksAddOn) {
        // Drinks add-on removed → a free_drinks promo now covers nothing.
        // Zero it, otherwise the stale promoDiscount keeps discounting a
        // line item that no longer exists (silent undercharge — the
        // save path used to keep the old value while the live preview
        // already showed 0).
        promoDiscount = 0;
        patch.promoDiscount = 0;
        patch.promoFreeDrinksCost = 0;
      }
      const pointsDiscount = booking.pointsDiscount || 0;
      const baseSubtotal = typeof next.subtotalOverride === 'number'
        ? Math.max(0, next.subtotalOverride)
        : computed.subtotal;
      // Keep the invariant subtotal === baseCharge + addOnTotal so the
      // canonical computeGrandTotal (webhook / scans) agrees with what we
      // store. When admin overrides the subtotal, fold the difference
      // into baseCharge (the venue-rental line).
      const newAddOnTotal = computed.addOnTotal;
      const newBaseCharge = typeof next.subtotalOverride === 'number'
        ? Math.max(0, baseSubtotal - newAddOnTotal)
        : computed.baseCharge;

      // Refundable security deposit resolution, in priority order:
      //   1. Explicit `securityDepositOverride` from admin — used both
      //      for opt-in tier bumps and for repairing legacy bookings
      //      whose deposit was wrongly auto-bumped.
      //   2. Sticky preserve — already-paid bookings keep their
      //      existing securityDeposit untouched (admin edits don't
      //      auto-bump).
      //   3. Tier formula — brand-new bookings still get the
      //      $1k/$2k/$4k auto-tier against the fresh subtotal.
      const wasPaid =
        booking.status === 'confirmed'
        || booking.status === 'completed'
        || !!booking.paymentVerifiedAt;
      const stickyDeposit =
        typeof next.securityDepositOverride === 'number'
          ? Math.max(0, next.securityDepositOverride)
          // 商業租場: the 按金 was typed by staff, never tier-derived.
          : (wasPaid || booking.isCommercial) && typeof booking.pricing.securityDeposit === 'number'
            ? booking.pricing.securityDeposit
            : computed.securityDeposit;
      // CANONICAL grand total: gross subtotal minus promo AND points,
      // plus the refundable deposit. Matches computeGrandTotal used by
      // the KPay webhook + scan-balance-mismatch, so front-end, webhook
      // and admin never disagree. Previously this subtracted promo only
      // (via effectiveSubtotal) and ignored pointsDiscount, and stored a
      // POST-promo subtotal — the root cause of the recurring drift.
      // 折扣優惠 (adminDiscount) joins promo + points as a deduction —
      // computed against the NEW pricing so a rent-scope % follows the
      // edited rent. Missing this left stored balanceDue discount-blind
      // (#TQdbWBlI showed 11,500 vs the real 9,750).
      const adminDisc = adminDiscountAmount({
        pricing: { baseCharge: newBaseCharge, addOnTotal: newAddOnTotal, subtotal: baseSubtotal, deposit: 0 },
        adminDiscount: booking.adminDiscount,
      });
      const effectiveGrandTotal =
        Math.max(0, baseSubtotal - promoDiscount - pointsDiscount - adminDisc) + stickyDeposit;
      const effectiveDeposit = calculateDeposit(effectiveGrandTotal, next.date);

      // payments[] is the SINGLE SOURCE OF TRUTH for what the customer
      // has paid (computeBalanceDue sums it via paidBase). Deriving it
      // from `oldGrandTotal − oldBalanceDue` compounded past errors (the
      // $4 phantom on #hlJJh9K5), so pricing edits never move "what was
      // paid" — only a recorded payment does.

      patch['pricing.baseCharge'] = newBaseCharge;
      patch['pricing.addOnTotal'] = newAddOnTotal;
      // GROSS (pre-promo) subtotal — the single stored convention now.
      // Consumers derive the effective total by subtracting promo/points.
      patch['pricing.subtotal'] = baseSubtotal;
      patch['pricing.securityDeposit'] = stickyDeposit;
      patch['pricing.deposit'] = effectiveDeposit;
      // balanceDue = what the customer still owes after past payments.
      // Clamp to 0 when customer overpaid (admin handles any refund out
      // of band — we don't auto-issue refunds from a booking edit).
      // Canonical: after 按金結算 the deposit is no longer collectable, so
      // computeBalanceDue switches to the settlement-derived figure. The
      // inline `effectiveGrandTotal − paid` re-added the settled
      // deposit and left #iMp5qQYR owing $899 after a post-settlement
      // save (pre-settlement the two formulas agree exactly).
      const newBalanceDue = computeBalanceDue({
        pricing: { baseCharge: newBaseCharge, addOnTotal: newAddOnTotal, securityDeposit: stickyDeposit },
        promoDiscount,
        pointsDiscount,
        adminDiscount: booking.adminDiscount,
        payments: booking.payments,
        depositRefund: booking.depositRefund,
      });
      patch.balanceDue = newBalanceDue;
      // Adding a charge (pax / add-on) to a booking that was already
      // settled ('completed') creates a fresh balance the customer must
      // pay — so it's no longer complete. Re-open it to 'confirmed' so
      // the pay-balance button reappears and the passcode/reminder flow
      // treats it as active again. (Heidi added pax to a completed but
      // future-dated booking and the $1,000 balance had no pay button.)
      if (newBalanceDue > 0 && booking.status === 'completed') {
        patch.status = 'confirmed';
      }
    }
  }

  await updateDoc(bookingRef, patch);
}

/** Set the outstanding balance for a booking (50%-deposit case). Use 0 to
 *  mark as fully paid; any positive number to record a remaining balance. */
export async function updateBookingBalance(id: string, balanceDue: number, balanceDueDate?: string) {
  const patch: Record<string, unknown> = {
    balanceDue,
    updatedAt: serverTimestamp(),
  };
  if (balanceDueDate) patch.balanceDueDate = balanceDueDate;
  if (balanceDue === 0) patch.balancePaidAt = serverTimestamp();
  await updateDoc(doc(db, 'bookings', id), patch);
}

export async function updateBookingDepositRefund(
  id: string,
  refundData: {
    amount: number;
    deductions: { label: string; amount: number }[];
    /** When deductions exceed the security deposit, this is the
     *  amount the customer still owes (e.g. +HK$250 for an
     *  un-deposited overtime charge). When > 0 we keep status as
     *  'confirmed' + set balanceDue so the booking re-enters the
     *  "needs follow-up payment" workflow; admin records the
     *  customer's offline payment via 已於線下付款 → balance hits
     *  0 → endpoint auto-flips to 'completed'. */
    overflowAmount?: number;
  }
) {
  const overflow = Math.max(0, refundData.overflowAmount || 0);
  const patch: Record<string, unknown> = {
    depositRefund: {
      amount: refundData.amount,
      deductions: refundData.deductions,
      refundedAt: serverTimestamp(),
    },
    updatedAt: serverTimestamp(),
  };
  if (overflow > 0) {
    patch.balanceDue = overflow;
    patch.status = 'confirmed';
  } else {
    patch.balanceDue = 0;
    patch.status = 'completed';
  }
  await updateDoc(doc(db, 'bookings', id), patch);
}

// ============ BLOCKED SLOTS ============

export async function createBlockedSlot(
  data: Omit<BlockedSlot, 'id'>
): Promise<string> {
  const ref = await addDoc(collection(db, 'blocked_slots'), data);
  return ref.id;
}
const createBlockedSlotRaw = createBlockedSlot;

/**
 * Create a blocked slot for an admin manual block. Earlier versions
 * propagated copies to every venue sharing the same physical space
 * (Sheung Wan A / B / A+B), but conflict CHECKS already expand via
 * venuesSharingSpace — propagating writes too produced phantom slots
 * that wrongly blocked sibling venues (Heidi 2026-06 incident: sw-b
 * booking phantom-blocked sw-a). Now a single write; reads still
 * correctly catch cross-room blocks via the expanding query.
 */
export async function createSharedBlockedSlot(
  data: Omit<BlockedSlot, 'id'>
): Promise<string> {
  return await createBlockedSlot(data);
}

/** On the PRODUCTION site, blocked slots from 🧪 test bookings are
 *  invisible — they must never grey out real availability. The test
 *  site keeps them so booking flows behave realistically there. */
function hideTestSlots(slots: BlockedSlot[]): BlockedSlot[] {
  const isProdHost = typeof window !== 'undefined'
    && ['spacohk.com', 'www.spacohk.com'].includes(window.location.hostname);
  return isProdHost ? slots.filter((s) => !(s as { isTest?: boolean }).isTest) : slots;
}

export async function getBlockedSlots(
  venueId: string,
  date: string
): Promise<BlockedSlot[]> {
  const q = query(
    collection(db, 'blocked_slots'),
    where('venueId', '==', venueId),
    where('date', '==', date)
  );
  const snap = await getDocs(q);
  return hideTestSlots(snap.docs.map((d) => ({ id: d.id, ...d.data() } as BlockedSlot)));
}

export async function getBlockedSlotsForMonth(
  venueId: string,
  yearMonth: string // "2024-03"
): Promise<BlockedSlot[]> {
  const startDate = `${yearMonth}-01`;
  const endDate = `${yearMonth}-31`;
  // Avoid the (venueId == X, date range) composite index requirement by
  // querying the date range only and filtering venueId on the client.
  const q = query(
    collection(db, 'blocked_slots'),
    where('date', '>=', startDate),
    where('date', '<=', endDate)
  );
  const snap = await getDocs(q);
  return hideTestSlots(snap.docs
    .map((d) => ({ id: d.id, ...d.data() } as BlockedSlot))
    .filter((s) => s.venueId === venueId));
}

export async function deleteBlockedSlot(id: string) {
  await deleteDoc(doc(db, 'blocked_slots', id));
}

// ============ CALENDAR EVENTS (site visits, deliveries) ============

export async function getCalendarEventsForMonth(
  yearMonth: string,
): Promise<CalendarEvent[]> {
  const startDate = `${yearMonth}-01`;
  const endDate = `${yearMonth}-31`;
  const q = query(
    collection(db, 'calendar_events'),
    where('date', '>=', startDate),
    where('date', '<=', endDate),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as CalendarEvent));
}

export async function deleteBlockedSlotsByBooking(bookingId: string) {
  const q = query(
    collection(db, 'blocked_slots'),
    where('bookingId', '==', bookingId)
  );
  const snap = await getDocs(q);
  for (const d of snap.docs) {
    await deleteDoc(d.ref);
  }
}

// ============ ADMIN ============

export async function getBookingsForDate(date: string): Promise<BookingRecord[]> {
  const q = query(
    collection(db, 'bookings'),
    where('date', '==', date)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as BookingRecord));
}

export async function getBookingsForMonth(yearMonth: string): Promise<BookingRecord[]> {
  const startDate = `${yearMonth}-01`;
  const endDate = `${yearMonth}-31`;
  const q = query(
    collection(db, 'bookings'),
    where('date', '>=', startDate),
    where('date', '<=', endDate)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as BookingRecord));
}

// ============ USERS (Admin) ============

export async function getAllUsers() {
  const snap = await getDocs(collection(db, 'users'));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
}

export async function getUserProfile(uid: string) {
  const snap = await getDoc(doc(db, 'users', uid));
  if (!snap.exists()) return null;
  return { uid: snap.id, ...snap.data() };
}

/**
 * Save a customer's WhatsApp number to their user profile so the next
 * booking can prefill it. Call on every booking submission.
 */
export async function updateUserWhatsapp(uid: string, whatsappPhone: string) {
  await updateDoc(doc(db, 'users', uid), {
    whatsappPhone,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Patch arbitrary editable fields on the user profile (account page).
 * Caller is responsible for restricting which fields are exposed in the UI.
 */
export async function updateUserProfile(
  uid: string,
  patch: Partial<{ displayName: string; phone: string; whatsappPhone: string }>
) {
  await updateDoc(doc(db, 'users', uid), {
    ...patch,
    updatedAt: serverTimestamp(),
  });
}

// ============ BOOKING — payment & refund updates (client SDK) ============

/** Persist refund destination collected on the booking confirmation page. */
export async function updateBookingRefundDetails(
  bookingId: string,
  refundDetails: import('@/types').RefundDetails
) {
  await updateDoc(doc(db, 'bookings', bookingId), {
    refundDetails,
    updatedAt: serverTimestamp(),
  });
}

/** Set the customer-chosen payment method (online/offline) on the booking. */
export async function updateBookingPaymentMethod(
  bookingId: string,
  paymentMethod: 'fps' | 'kpay' | 'stripe' | 'bank'
) {
  await updateDoc(doc(db, 'bookings', bookingId), {
    paymentMethod,
    status: 'awaiting_payment',
    updatedAt: serverTimestamp(),
  });
}

/** Save uploaded offline-payment receipt URL + flip status to awaiting_review. */
export async function updateBookingReceiptUploaded(
  bookingId: string,
  receiptUrl: string
) {
  await updateDoc(doc(db, 'bookings', bookingId), {
    receiptUrl,
    paymentReceiptUploadedAt: serverTimestamp(),
    status: 'awaiting_review',
    updatedAt: serverTimestamp(),
  });
}

// ============ LOYALTY POINTS ============

/** Credit N loyalty points to a user. 100 pts = HK$1 (rate set per
 *  product spec: $1 spent = 1 point). Caller is responsible for
 *  computing the correct amount — typically:
 *      subtotal (rental + add-ons, excludes security deposit)
 *      + any portion of the security deposit that was forfeited
 *        (kept by SPACO as cleaning/damage deduction)
 *  Returns the actual amount credited. */
export async function creditLoyaltyPoints(userId: string, points: number): Promise<number> {
  const result = await adjustPoints(userId, Math.floor(points));
  return result.amount;
}

async function adjustPoints(userId: string, amount: number): Promise<{ amount: number; ok: boolean }> {
  const response = await adminApiFetch('/api/admin/loyalty-adjust', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId, amount }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'POINTS_FAILED');
  return result;
}

export async function redeemLoyaltyPoints(userId: string, pointsToUse: number): Promise<boolean> {
  return (await adjustPoints(userId, -Math.floor(pointsToUse))).ok;
}

/** Loyalty redemption helpers — re-exported from the pure bookingMoney
 *  module so the conversion rate has ONE definition. A second copy is how
 *  the create route ended up storing pointsDiscount at 100x. */
export { POINTS_PER_HKD, pointsToHkd, hkdToPoints } from './bookingMoney';

// ============ RECEIPT UPLOAD ============

export async function updateBookingReceipt(bookingId: string, receiptUrl: string) {
  await updateDoc(doc(db, 'bookings', bookingId), {
    receiptUrl,
    status: 'awaiting_payment',
    updatedAt: serverTimestamp(),
  });
}

// ============ BUSINESS DOCUMENTS (Quotation / Invoice / Receipt) ============

const DOC_PREFIX: Record<DocumentType, string> = {
  quotation: 'QUO',
  invoice: 'INV',
  receipt: 'RCP',
};

/**
 * Generate the next sequential document number for a given type and year.
 * Format: {PREFIX}-{YEAR}-{0001+}
 * Example: QUO-2026-0001
 *
 * Uses a single-field query (type == X) and computes the max sequence on
 * the client to avoid requiring a Firestore composite index.
 */
export async function generateDocumentNumber(type: DocumentType): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = DOC_PREFIX[type];
  const yearPrefix = `${prefix}-${year}-`;

  const q = query(collection(db, 'documents'), where('type', '==', type));
  const snap = await getDocs(q);

  let maxSeq = 0;
  for (const d of snap.docs) {
    const data = d.data() as BusinessDocument;
    if (!data.number?.startsWith(yearPrefix)) continue;
    const seq = parseInt(data.number.substring(yearPrefix.length), 10);
    if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
  }

  return `${yearPrefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

export async function createDocument(
  data: Omit<BusinessDocument, 'id' | 'number' | 'createdAt' | 'updatedAt' | 'revisions'>,
  staff: { uid: string; email?: string }
): Promise<string> {
  const number = await generateDocumentNumber(data.type);
  const ref = await addDoc(collection(db, 'documents'), {
    ...data,
    number,
    createdAt: serverTimestamp(),
    createdBy: staff.uid,
    createdByEmail: staff.email || '',
    updatedAt: serverTimestamp(),
    updatedBy: staff.uid,
    updatedByEmail: staff.email || '',
    revisions: [],
  });
  return ref.id;
}

export async function updateDocument(
  id: string,
  data: Partial<BusinessDocument>,
  staff: { uid: string; email?: string },
  changeSummary?: string
) {
  // Push a revision entry so we keep an audit trail
  const revision: DocumentRevision = {
    timestamp: new Date(),
    editedBy: staff.uid,
    editedByEmail: staff.email || '',
    changeSummary: changeSummary || 'Updated',
  };
  await updateDoc(doc(db, 'documents', id), {
    ...data,
    updatedAt: serverTimestamp(),
    updatedBy: staff.uid,
    updatedByEmail: staff.email || '',
    revisions: arrayUnion(revision),
  });
}

export async function getDocument(id: string): Promise<BusinessDocument | null> {
  const snap = await getDoc(doc(db, 'documents', id));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() } as BusinessDocument;
}

export async function getAllDocuments(typeFilter?: DocumentType): Promise<BusinessDocument[]> {
  // Avoid composite index by sorting client-side
  const q = typeFilter
    ? query(collection(db, 'documents'), where('type', '==', typeFilter))
    : query(collection(db, 'documents'));
  const snap = await getDocs(q);
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as BusinessDocument);
  // Sort newest first — handles Firestore Timestamp objects + missing values
  docs.sort((a, b) => {
    const at = (a.createdAt as { seconds?: number } | null)?.seconds || 0;
    const bt = (b.createdAt as { seconds?: number } | null)?.seconds || 0;
    return bt - at;
  });
  return docs;
}

export async function deleteDocument(id: string) {
  await deleteDoc(doc(db, 'documents', id));
}

