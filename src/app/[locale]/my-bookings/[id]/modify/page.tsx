'use client';
import { useBookingRules } from '@/lib/bookingRulesClient';

// Customer-facing booking modification — D2 (add add-ons).
//
// Lets the customer ADD add-ons to a confirmed booking (no removal,
// no quantity decrease). Computes the price diff vs the original
// booking and pushes that into balanceDue so the existing pay-balance
// flow handles the actual payment (Stripe + offline both supported).
//
// Hard rules:
//   • Modify deadline: ≥ 24 hrs before booking start
//   • Food / shisha add-ons: ≥ 48 hrs before booking start (existing
//     2-day-advance rule from the original booking flow)
//   • Existing add-on qty cannot be decreased

import { useEffect, useMemo, useState } from 'react';
import { useLocale } from 'next-intl';
import { useParams } from 'next/navigation';
import { useRouter, Link } from '@/i18n/routing';
import { useAuth } from '@/contexts/AuthContext';
import { getBooking, getBlockedSlots } from '@/lib/firestore';
import { getPeakDay } from '@/lib/peakDays';
import { resolvePeakRule } from '@/lib/peakDayRules';
import type { PeakDayConfig } from '@/types';
import { venuesSharingSpace } from '@/lib/venues';
import { findVenueNow, useVenueRegistryReady } from '@/lib/useRegistryVenue';
import { loadAllVenues, conflictIdsFor } from '@/lib/venueRegistry';
import {
  allAddOns, findAddOn, calculatePricing,
  earlySetupPricePerHour, calcCateringTotal,
  fixedRentOf, addOnAvailableAt,
  peakSurchargeOverrideOf,
} from '@/lib/pricing';
import { useAddOnConfig } from '@/lib/addOnConfigClient';
import CateringPickerModal, { type CateringSelection } from '@/components/booking/CateringPickerModal';
import HotpotSoupPicker from '@/components/booking/HotpotSoupPicker';
import {
  HOTPOT_EXTRA_SOUP_ID, HOTPOT_EXTRA_SOUP_PRICE, HOTPOT_MIN_ADVANCE_DAYS, HOTPOT_TWO_SOUP_MIN_EQUIV,
  hotpotExtraSoupOffset, hotpotPackageEntry, hotpotSelectionError, hotpotSoupSlots, isHotpotAddOn,
  normalizeHotpotAddOns, withHotpotSoups,
} from '@/lib/hotpot';
import { paymentErrorMessage } from '@/lib/paymentErrors';
import { BookingRecord, AddOnOptions } from '@/types';
import {
  ArrowLeft, Plus, Minus, Check, AlertCircle, Loader2, Info, Clock,
} from 'lucide-react';

const CLEANING_BUFFER_MIN = 60;
function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
}

interface CartEntry { id: string; quantity: number; options?: AddOnOptions }

export default function ModifyBookingPage() {
  const locale = useLocale() as 'zh' | 'en';
  const addOnCfgVersion = useAddOnConfig(); // 附加服務管理 settings
  useBookingRules(); // 預訂規則: deposit tiers, instalment
  const params = useParams();
  const router = useRouter();
  const bookingId = params.id as string;
  const { user, loading: authLoading } = useAuth();

  const [booking, setBooking] = useState<BookingRecord | null>(null);
  const [peakCfg, setPeakCfg] = useState<PeakDayConfig | null>(null);
  useEffect(() => {
    if (!booking?.date) { setPeakCfg(null); return; }
    let stale = false;
    getPeakDay(booking.date).then((c) => { if (!stale) setPeakCfg(c); });
    return () => { stale = true; };
  }, [booking?.date]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  /** Cart starts identical to the booking. Customer can only ADD. */
  const [cart, setCart] = useState<CartEntry[]>([]);
  /** Original quantities for guard rails — cart entry can't go below these. */
  const [floor, setFloor] = useState<Record<string, number>>({});
  /** Original guest counts as floors — customer can only increase. */
  const [adultCount, setAdultCount] = useState<number>(0);
  const [childCount, setChildCount] = useState<number>(0);
  const [adultFloor, setAdultFloor] = useState<number>(0);
  const [childFloor, setChildFloor] = useState<number>(0);
  /** Time fields. Start can only move EARLIER, end can only move LATER. */
  const [startTime, setStartTime] = useState<string>('');
  const [endTime, setEndTime] = useState<string>('');
  const [startFloor, setStartFloor] = useState<string>('');
  const [endFloor, setEndFloor] = useState<string>('');
  const [timeConflict, setTimeConflict] = useState<string | null>(null);

  useEffect(() => {
    if (authLoading) return;
    if (!user) { router.push('/'); return; }
    getBooking(bookingId)
      .then((b) => {
        if (!b) {
          setError(locale === 'zh' ? '找不到預訂' : 'Booking not found');
        } else if (b.userId !== user.uid) {
          setError(locale === 'zh' ? '無權修改此預訂' : 'Not authorized');
        } else {
          setBooking(b);
          setCart((b.addOns || []).map((a) => ({ ...a })));
          const f: Record<string, number> = {};
          for (const a of (b.addOns || [])) f[a.id] = a.quantity;
          setFloor(f);
          // Adult/child floors come from the booking. Legacy bookings
          // without a split fall back to all-adults.
          const adults = b.adultCount ?? b.guestCount ?? 0;
          const kids = b.childCount ?? 0;
          setAdultCount(adults);
          setChildCount(kids);
          setAdultFloor(adults);
          setChildFloor(kids);
          setStartTime(b.startTime);
          setEndTime(b.endTime);
          setStartFloor(b.startTime);
          setEndFloor(b.endTime);
        }
      })
      .finally(() => setLoading(false));
  }, [bookingId, user, authLoading, router, locale]);

  // 分店管理 venues too — a customer at HART could not modify at all.
  useVenueRegistryReady();
  const venue = booking ? (findVenueNow(booking.venueId) ?? null) : null;

  const startMs = booking ? new Date(`${booking.date}T${booking.startTime}:00+08:00`).getTime() : 0;
  const hoursUntilStart = booking ? (startMs - Date.now()) / 3600000 : Infinity;
  const canModify = !!booking && (booking.status === 'confirmed' || booking.status === 'awaiting_payment') && hoursUntilStart >= 24;
  const canAddFood = hoursUntilStart >= 48;
  // Hotpot needs one more day than the other food add-ons (3 days).
  const canAddHotpot = hoursUntilStart >= HOTPOT_MIN_ADVANCE_DAYS * 24;

  // Package bookings: flat price — only early-setup can be self-added.
  const isPackage = !!booking?.packageSlug;

  // Add-ons currently visible (filter out shisha — out of D2 scope —
  // and venue-incompatible items). Package bookings only see early-setup.
  const visibleAddOns = useMemo(() => {
    if (!venue) return [];
    return allAddOns().filter((a) => {
      if (isPackage) return a.id === 'early-setup' || a.id === 'catering';
      if (a.id === 'shisha') return false; // D2 skip
      // Staff settings (switched off / other branches only), then the
      // built-in venue rules. Something already on the booking stays
      // listed so it can still be seen and kept.
      return addOnAvailableAt(a.id, venue) || !!booking?.addOns?.some((x) => x.id === a.id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venue, isPackage, booking, addOnCfgVersion]);

  // Catering picker (package flow) — options-driven, needs the modal.
  const [cateringModalOpen, setCateringModalOpen] = useState(false);
  const cartCatering = cart.find((c) => c.id === 'catering');
  const bookedCatering = booking?.addOns?.find((a) => a.id === 'catering');
  const cateringSelection = (cartCatering?.options ?? undefined) as Partial<CateringSelection> | undefined;

  // Diff calculation — full pricing recalc with new cart, compared
  // to the original. Use the booking's own subtotal as baseline so
  // we don't have to round-trip the venue rate / hours / pax.
  const newGuestCount = adultCount + childCount;
  // Booking is overnight when the original record carried an endDate
  // distinct from date. Modify is "extend only" so the overnight flag
  // never changes here — we just need it to compute hours correctly.
  const isOvernight = !!booking?.endDate && booking.endDate !== booking.date;

  // ─── Hotpot soup bases (火鍋湯底) — rules in lib/hotpot.ts ───
  // A hotpot package must carry one soup pick per pot. The 15 line is the
  // CHARGED headcount (a child counts ½): 1 pot under 15 (+1 with the
  // paid extra soup base), 2 from 15. Adding guests here can move a
  // booking across that line, so the pot count follows the NEW headcount.
  const newAdultEquiv = adultCount + 0.5 * childCount;
  const bookedAdultEquiv = adultFloor + 0.5 * childFloor;
  const hotpotEntry = hotpotPackageEntry(cart);
  const hotpotSlots = hotpotSoupSlots(newAdultEquiv, cart);
  const hotpotSoupPicks = hotpotEntry?.options?.soupBases || [];
  const paidExtraSoupQty = floor[HOTPOT_EXTRA_SOUP_ID] || 0;
  const hotpotSoupOK = isPackage || hotpotSelectionError(cart, newAdultEquiv) === null;
  // Growing from under 15 to 15: two soups are now included, so the extra
  // soup base already paid for comes off the bill — its price is offset
  // against what the added guests cost. The customer keeps both soups.
  const extraSoupOffset = isPackage ? 0 : hotpotExtraSoupOffset(booking?.addOns, bookedAdultEquiv, newAdultEquiv);
  // The extra soup base is only on offer with a hotpot package, and only
  // while the group is under 15. One already paid for stays visible.
  const showExtraSoup = extraSoupOffset === 0
    && (paidExtraSoupQty > 0 || (!!hotpotEntry && newAdultEquiv < HOTPOT_TWO_SOUP_MIN_EQUIV));
  useEffect(() => {
    setCart((prev) => {
      if (extraSoupOffset > 0) return normalizeHotpotAddOns(prev, newAdultEquiv);
      if (paidExtraSoupQty > 0) {
        // Back under 15 on this form (the added guests were taken off
        // again): the paid extra soup base returns. Otherwise never touch
        // an extra soup base the customer already paid for.
        const next = prev.some((a) => a.id === HOTPOT_EXTRA_SOUP_ID)
          ? prev
          : [...prev, { id: HOTPOT_EXTRA_SOUP_ID, quantity: paidExtraSoupQty }];
        return hotpotPackageEntry(next)
          ? normalizeHotpotAddOns(next, newAdultEquiv, { stripIncludedExtra: false })
          : next;
      }
      return normalizeHotpotAddOns(prev, newAdultEquiv);
    });
  }, [cart, newAdultEquiv, paidExtraSoupQty, extraSoupOffset]);

  const newHours = useMemo(() => {
    if (!startTime || !endTime) return booking?.hours ?? 0;
    const endMin = toMin(endTime) + (isOvernight ? 24 * 60 : 0);
    return Math.max(0, (endMin - toMin(startTime)) / 60);
  }, [startTime, endTime, booking?.hours, isOvernight]);
  const newPricing = useMemo(() => {
    if (!venue || !booking) return null;
    return calculatePricing(
      venue,
      booking.isWeekend,
      newHours,
      newGuestCount,
      cart,
      childCount,
      resolvePeakRule(peakCfg, booking.venueId)?.surchargePerHead || 0,
      peakSurchargeOverrideOf(booking),
      fixedRentOf(booking),
      booking.date,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venue, booking, cart, newGuestCount, childCount, newHours, peakCfg, addOnCfgVersion]);

  // Package bookings: diff is ADDITIVE (setup hrs × venue rate) — the
  // per-head calculatePricing result must never touch a flat package
  // price (#m4Dg9Gb0 clobber incident).
  const pkgSetupQty = cart.find((c) => c.id === 'early-setup')?.quantity || 0;
  const pkgSetupDiff = isPackage && venue
    ? Math.max(0, (pkgSetupQty - (floor['early-setup'] || 0)) * earlySetupPricePerHour(venue))
    : 0;
  // Catering diff (package flow) — new total vs what's already booked.
  const pkgCateringDiff = isPackage
    ? Math.max(0,
        (cartCatering ? calcCateringTotal(cartCatering.options || {}, undefined, booking?.date) : 0)
        - (bookedCatering ? calcCateringTotal(bookedCatering.options || {}, undefined, booking?.date) : 0))
    : 0;
  const subtotalDiff = isPackage
    ? pkgSetupDiff + pkgCateringDiff
    : (newPricing && booking ? Math.max(0, newPricing.subtotal - booking.pricing.subtotal) : 0);
  const guestsChanged = adultCount !== adultFloor || childCount !== childFloor;
  const timeChanged = startTime !== startFloor || endTime !== endFloor;

  // Live time conflict check — runs whenever time changes.
  // Compares the proposed window (incl. 1-hr cleaning buffer) against
  // every other booking / cleaning / admin block on the same date for
  // the venue (or any venue sharing physical space).
  const setupQty = cart.find((c) => c.id === 'early-setup')?.quantity || 0;
  const setupQtyChanged = setupQty !== (floor['early-setup'] || 0);

  useEffect(() => {
    if (!booking || !venue || (!timeChanged && !setupQtyChanged)) {
      setTimeConflict(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const overnight = isOvernight;
        const endDate = overnight && booking.endDate ? booking.endDate : booking.date;
        // Build the windows to check. Overnight bookings split into Day 1
        // (start → 23:59) and Day 2 (00:00 → end + cleaning buffer).
        const windows: { date: string; start: number; end: number }[] = overnight
          ? [
              { date: booking.date, start: toMin(startTime), end: 24 * 60 },
              { date: endDate, start: 0, end: toMin(endTime) + CLEANING_BUFFER_MIN },
            ]
          : [{ date: booking.date, start: toMin(startTime), end: toMin(endTime) + CLEANING_BUFFER_MIN }];
        // Early setup window — locked BEFORE start; also collides with
        // the previous booking's cleaning buffer.
        if (setupQty > 0) {
          windows.push({
            date: booking.date,
            start: Math.max(0, toMin(startTime) - setupQty * 60),
            end: toMin(startTime),
          });
        }

        const venueIds = await loadAllVenues()
          .then((all) => conflictIdsFor(booking.venueId, all))
          .catch(() => venuesSharingSpace(booking.venueId));
        for (const vid of venueIds) {
          for (const w of windows) {
            const blocks = await getBlockedSlots(vid, w.date);
            for (const b of blocks) {
              if (b.bookingId === booking.id) continue;  // skip our own
              const bStart = toMin(b.startTime);
              const bEnd = toMin(b.endTime);
              if (w.start < bEnd && bStart < w.end) {
                if (cancelled) return;
                const isSetupWindow = setupQty > 0 && w.end === toMin(startTime) && w.start < toMin(startTime);
                setTimeConflict(isSetupWindow && !timeChanged
                  ? (locale === 'zh'
                      ? `提早入場佈置時段同上一個預訂撞咗時間（${b.startTime}–${b.endTime}，需預留 1 小時清潔），不能加。`
                      : `Early setup window conflicts with the previous booking (${b.startTime}–${b.endTime}, 1-hr cleaning buffer required).`)
                  : (locale === 'zh'
                      ? `撞到其他預訂（${b.startTime}–${b.endTime}），請揀其他時間。`
                      : `Conflicts with another booking (${b.startTime}–${b.endTime}).`));
                return;
              }
            }
          }
        }
        if (!cancelled) setTimeConflict(null);
      } catch {
        if (!cancelled) setTimeConflict(null);
      }
    })();
    return () => { cancelled = true; };
  }, [startTime, endTime, booking, venue, timeChanged, setupQtyChanged, setupQty, isOvernight, locale]);

  const FOOD_IDS = new Set(['bbq-standard', 'bbq-premium', 'bbq-grill', 'hotpot-standard', 'hotpot-seafood', 'hotpot-extra-soup']);

  function getQty(id: string): number {
    return cart.find((c) => c.id === id)?.quantity || 0;
  }
  function isFloor(id: string, qty: number): boolean {
    return qty <= (floor[id] || 0);
  }

  /** Add or increase quantity. Mirrors the mutual-exclusivity rules
   *  from the booking page (BBQ standard ↔ premium, BYO + grill).
   *  We only let the customer ADD here; existing items at floor cannot
   *  be removed. */
  function inc(id: string) {
    setCart((prev) => {
      const existing = prev.find((c) => c.id === id);
      // BBQ mutex: adding bbq-standard with bbq-premium present is OK
      // only if premium isn't already in the original. Same for premium.
      // For modify, simplest: no mutex enforcement here — the customer
      // already chose at booking time. Just allow stacking.
      // Respect the catalog cap (e.g. one extra soup base, two grills).
      const max = findAddOn(id)?.maxQuantity;
      if (existing) {
        if (max !== undefined && existing.quantity >= max) return prev;
        return prev.map((c) => c.id === id ? { ...c, quantity: c.quantity + 1 } : c);
      }
      return [...prev, { id, quantity: 1 }];
    });
  }
  function dec(id: string) {
    setCart((prev) => {
      const existing = prev.find((c) => c.id === id);
      if (!existing) return prev;
      const newQty = existing.quantity - 1;
      const min = floor[id] || 0;
      if (newQty < min) return prev; // can't go below original
      if (newQty === 0) return prev.filter((c) => c.id !== id);
      return prev.map((c) => c.id === id ? { ...c, quantity: newQty } : c);
    });
  }

  async function handleSave() {
    if (!booking || subtotalDiff <= 0 || !newPricing) return;
    if (timeConflict || !hotpotSoupOK) return;
    if (!user) { setError(locale === 'zh' ? '請先登入' : 'Please sign in'); return; }
    setSubmitting(true);
    try {
      // All customer edits (add-ons, guests, AND time) now go through the
      // server route. It re-verifies ownership + the add-only policy,
      // recomputes pricing/balanceDue with the canonical GROSS formula, and
      // — for time changes — rewrites the venue's blocked_slots atomically
      // (which the Firestore rules only allow staff to touch). The customer
      // never writes pricing/balanceDue directly, so the rules can freeze
      // those fields on owner writes (Batch A2).
      const idToken = await user.getIdToken();
      const res = await fetch(`/api/bookings/${booking.id}/modify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          addOns: cart,
          ...(guestsChanged ? { adultCount, childCount } : {}),
          ...(timeChanged ? { startTime, endTime } : {}),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        if (data.error === 'SLOT_CONFLICT') {
          const setupAdded = (cart.find((c) => c.id === 'early-setup')?.quantity || 0)
            > (floor['early-setup'] || 0);
          setError(setupAdded
            ? (locale === 'zh'
                ? '提早入場佈置時段同上一個預訂撞咗時間（上一個預訂完場後需預留 1 小時清潔），未能加入。'
                : 'The early setup window conflicts with the previous booking (1-hr cleaning buffer required), so it cannot be added.')
            : (locale === 'zh'
                ? '你揀嘅時段啱啱俾人訂咗，請返回揀過其他時間。'
                : 'That time slot was just taken — please pick another time.'));
        } else if (data.error === 'deadline-passed') {
          setError(locale === 'zh'
            ? '距離活動少於 24 小時，已唔可以自助修改，請 WhatsApp 我哋。'
            : 'Less than 24 hours to start — please WhatsApp us.');
        } else if (data.error === 'food-deadline-passed') {
          setError(locale === 'zh'
            ? '距離活動少於 48 小時，BBQ／火鍋等唔可以後加。'
            : 'Food add-ons can no longer be added within 48 hours.');
        } else if (data.error === 'HOTPOT_SOUP_REQUIRED' || data.error === 'HOTPOT_EXTRA_SOUP_INVALID' || data.error === 'HOTPOT_LEAD_TIME') {
          setError(paymentErrorMessage(data.error, locale));
        } else {
          setError((locale === 'zh' ? '儲存失敗：' : 'Save failed: ') + (data.error || 'unknown'));
        }
        setSubmitting(false);
        return;
      }
      router.push(`/book/${booking.branchSlug}/pay-balance/${booking.id}`);
    } catch (err) {
      setError((locale === 'zh' ? '儲存失敗：' : 'Save failed: ') + (err instanceof Error ? err.message : 'unknown'));
      setSubmitting(false);
    }
  }

  if (authLoading || loading) {
    return <div className="pt-28 min-h-screen flex items-center justify-center"><div className="animate-pulse text-ink-soft">Loading…</div></div>;
  }
  if (error || !booking) {
    return (
      <div className="pt-28 min-h-screen flex items-center justify-center">
        <div className="text-center">
          <p className="text-rose-500 mb-4">{error || 'Error'}</p>
          <Link href="/my-bookings" className="text-sm text-pink hover:underline">{locale === 'zh' ? '← 返回' : '← Back'}</Link>
        </div>
      </div>
    );
  }

  if (!canModify) {
    return (
      <div className="pt-28 min-h-screen flex items-center justify-center">
        <div className="glass-card p-8 max-w-md text-center">
          <AlertCircle size={32} className="mx-auto mb-3 text-amber-500" />
          <h1 className="text-xl font-bold mb-2">{locale === 'zh' ? '已過修改期限' : 'Modification Closed'}</h1>
          <p className="text-sm text-ink-soft mb-4">
            {locale === 'zh'
              ? '預約開始前 24 小時內已唔可以自助修改。如有需要請 WhatsApp 我哋。'
              : 'Self-service modifications are closed within 24 hours of start. Please WhatsApp us instead.'}
          </p>
          <Link href={`/my-bookings/${booking.id}`} className="text-sm text-pink hover:underline">
            {locale === 'zh' ? '← 返回詳情' : '← Back to detail'}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="pt-28 pb-20">
      <div className="max-content mx-auto px-6 md:px-12 lg:px-20">
        <div className="max-w-2xl mx-auto space-y-5">
          <Link href={`/my-bookings/${booking.id}`} className="inline-flex items-center gap-2 text-sm text-ink-soft hover:text-pink">
            <ArrowLeft size={14} /> {locale === 'zh' ? '返回詳情' : 'Back to detail'}
          </Link>

          <div>
            <h1 className="text-heading">
              <span className="text-gradient-pink">{locale === 'zh' ? '修改預訂' : 'Modify Booking'}</span>
            </h1>
            <p className="text-ink-soft mt-2 text-sm">
              {venue?.name[locale]} · {booking.date} {booking.startTime}–{booking.endTime}{isOvernight ? (locale === 'zh' ? `（翌日 ${booking.endDate}）` : ` (next day ${booking.endDate})`) : ''}
            </p>
            <p className="text-xs text-ink-soft mt-1">
              {locale === 'zh' ? '只可以加（人數／附加服務），唔可以減；確認後系統會將差額加入尾數，跳去付款頁。' : 'Add-only (guests / add-ons) — saving recomputes the balance and redirects to pay-balance.'}
            </p>
          </div>

          {!canAddFood && (
            <div className="rounded-2xl bg-amber-50 border border-amber-200 px-4 py-3 flex items-start gap-2.5">
              <AlertCircle size={16} className="text-amber-600 mt-0.5 shrink-0" />
              <p className="text-xs text-amber-800 leading-relaxed">
                {locale === 'zh'
                  ? '距離活動少於 48 小時，BBQ／火鍋等需要供應商準備嘅 add-ons 已經唔可以後加。其他項目（如場地租用爐）仲可以加。'
                  : 'Less than 48 hours from start — BBQ / hotpot add-ons can no longer be added. Other items (like grill rental) are still available.'}
              </p>
            </div>
          )}

          {/* Time modify (D4) — start can only move earlier, end only later.
           *  Hidden for package bookings (flat-priced; only early-setup
           *  can be self-added). */}
          {!isPackage && (
          <div className="glass-card p-5">
            <div className="flex items-center gap-2 mb-3">
              <Clock size={16} className="text-pink" />
              <p className="font-semibold">{locale === 'zh' ? '預約時段' : 'Booking Time'}</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-ink-soft mb-1">
                  {locale === 'zh' ? '開始時間（只可提早）' : 'Start (only earlier)'}
                </label>
                <select
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                >
                  {Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`)
                    .filter((t) => toMin(t) <= toMin(startFloor))
                    .map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-ink-soft mb-1">
                  {locale === 'zh' ? '結束時間（只可延遲）' : 'End (only later)'}
                </label>
                <select
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                >
                  {Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`)
                    .filter((t) => toMin(t) >= toMin(endFloor))
                    .map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                </select>
              </div>
            </div>
            <p className="text-[11px] text-ink-soft mt-2">
              {locale === 'zh'
                ? `已預訂 ${startFloor}–${endFloor}（共 ${booking.hours} 小時）。延長後系統會自動 check 撞時間 + 預留 1 小時清潔。`
                : `Booked: ${startFloor}–${endFloor} (${booking.hours} hrs). Extending will auto-check conflicts + 1-hr cleaning buffer.`}
            </p>
            {timeConflict && (
              <div className="mt-3 rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700 flex items-start gap-1.5">
                <AlertCircle size={12} className="mt-0.5 shrink-0" />
                {timeConflict}
              </div>
            )}
            {timeChanged && !timeConflict && (
              <p className="text-xs text-emerald-700 mt-2">
                {locale === 'zh' ? `✓ 時段可用（新時段 ${newHours} 小時）` : `✓ Available (${newHours} hrs)`}
              </p>
            )}
          </div>
          )}

          {/* Package bookings: setup-conflict warning surfaces here since
           *  the time card above is hidden. */}
          {isPackage && timeConflict && (
            <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700 flex items-start gap-1.5">
              <AlertCircle size={12} className="mt-0.5 shrink-0" />
              {timeConflict}
            </div>
          )}

          {/* Guest count modify (D3) — only +, floors locked */}
          {!isPackage && (
          <div className="glass-card p-5">
            <p className="font-semibold mb-3">{locale === 'zh' ? '預約人數' : 'Guests'}</p>

            <div className="flex items-center justify-between mb-3">
              <div>
                <p className="text-sm font-semibold">{locale === 'zh' ? '成人' : 'Adults'}</p>
                <p className="text-[11px] text-ink-soft">
                  {locale === 'zh' ? `已預訂 ${adultFloor}（不可減少）` : `Booked: ${adultFloor} (locked)`}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setAdultCount(Math.max(adultFloor, adultCount - 1))}
                  disabled={adultCount <= adultFloor}
                  className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white disabled:opacity-30"
                >
                  <Minus size={14} />
                </button>
                <span className="w-6 text-center font-semibold">{adultCount}</span>
                <button
                  type="button"
                  onClick={() => setAdultCount(adultCount + 1)}
                  className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white"
                >
                  <Plus size={14} />
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-white/40 pt-3">
              <div>
                <p className="text-sm font-semibold">{locale === 'zh' ? '小童 (1–9 歲)' : 'Children (1–9)'}</p>
                <p className="text-[11px] text-ink-soft">
                  {locale === 'zh'
                    ? `已預訂 ${childFloor}（不可減少；半價）`
                    : `Booked: ${childFloor} (locked; half price)`}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setChildCount(Math.max(childFloor, childCount - 1))}
                  disabled={childCount <= childFloor}
                  className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white disabled:opacity-30"
                >
                  <Minus size={14} />
                </button>
                <span className="w-6 text-center font-semibold">{childCount}</span>
                <button
                  type="button"
                  onClick={() => setChildCount(childCount + 1)}
                  className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white"
                >
                  <Plus size={14} />
                </button>
              </div>
            </div>

            {guestsChanged && (
              <p className="text-xs text-emerald-700 mt-3">
                {locale === 'zh'
                  ? `+${(adultCount - adultFloor) + (childCount - childFloor)} 人（場地租用 / BBQ / 火鍋 / 飲品按計價人數重新計）`
                  : `+${(adultCount - adultFloor) + (childCount - childFloor)} pax (rental / BBQ / hotpot / drinks recompute)`}
              </p>
            )}
          </div>
          )}

          <div className="space-y-3">
            {visibleAddOns.map((a) => {
              const qty = getQty(a.id);
              const atFloor = isFloor(a.id, qty);
              const isFood = FOOD_IDS.has(a.id);
              const hotpotLate = isHotpotAddOn(a.id) && !canAddHotpot;
              const lockedFood = isFood && (!canAddFood || hotpotLate) && qty === (floor[a.id] || 0);
              // Catering — options-driven, opens the picker modal instead
              // of a quantity stepper. Add/expand only (≥48h lead time).
              if (a.id === 'catering') {
                const cateringLocked = !canAddFood && !bookedCatering;
                const cartTotal = cartCatering ? calcCateringTotal(cartCatering.options || {}, undefined, booking?.date) : 0;
                return (
                  <div key={a.id} className={`glass-card p-5 ${pkgCateringDiff > 0 ? 'border-accent/40 bg-accent/5' : ''} ${cateringLocked ? 'opacity-50' : ''}`}>
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold">{a.name[locale]}</p>
                        <p className="text-xs text-muted mt-1">{a.description?.[locale]}</p>
                        {cartCatering && (
                          <p className="text-xs text-pink font-semibold mt-1">
                            {locale === 'zh'
                              ? `已揀 ${((cartCatering.options as { dishCodes?: string[] })?.dishCodes || []).length} 盤 · 小計 HK$${cartTotal.toLocaleString()}`
                              : `${((cartCatering.options as { dishCodes?: string[] })?.dishCodes || []).length} portions · HK$${cartTotal.toLocaleString()}`}
                          </p>
                        )}
                        {cateringLocked && (
                          <p className="text-[11px] text-amber-700 mt-1">
                            {locale === 'zh' ? '距離活動少於 48 小時，唔可以後加到會' : 'Cannot add catering within 48 hours of the event'}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={cateringLocked}
                        onClick={() => setCateringModalOpen(true)}
                        className={`shrink-0 px-3 py-2 rounded-pill text-xs font-bold transition-colors disabled:cursor-not-allowed ${
                          cartCatering ? 'bg-pink text-white' : 'bg-pink/10 text-pink hover:bg-pink/20'
                        }`}
                      >
                        {cartCatering
                          ? (locale === 'zh' ? '編輯選擇' : 'Edit')
                          : (locale === 'zh' ? '揀餐單' : 'Pick menu')}
                      </button>
                    </div>
                  </div>
                );
              }
              if (a.id === HOTPOT_EXTRA_SOUP_ID && !showExtraSoup) return null;
              const showSoupPicker = hotpotEntry?.id === a.id;
              return (
                <div key={a.id} className={`glass-card p-5 ${qty > (floor[a.id] || 0) ? 'border-accent/40 bg-accent/5' : ''} ${lockedFood && !showSoupPicker ? 'opacity-50' : ''}`}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold">
                        {a.name[locale]}
                        {a.id === 'early-setup' && venue && (
                          <span className="text-pink font-bold ml-2">
                            +HK${earlySetupPricePerHour(venue).toLocaleString()}/{locale === 'zh' ? '小時' : 'hr'}
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-muted mt-1">{a.description?.[locale]}</p>
                      {(floor[a.id] || 0) > 0 && (
                        <p className="text-[11px] text-emerald-700 mt-1">
                          {locale === 'zh' ? `已預訂 × ${floor[a.id]}（不可減少）` : `Already booked × ${floor[a.id]} (locked)`}
                        </p>
                      )}
                      {hotpotLate && canAddFood && !(floor[a.id] > 0) && (
                        <p className="text-[11px] text-amber-700 mt-1">
                          {locale === 'zh'
                            ? `距離活動少於 ${HOTPOT_MIN_ADVANCE_DAYS} 日，火鍋唔可以後加`
                            : `Hotpot cannot be added within ${HOTPOT_MIN_ADVANCE_DAYS} days of the event`}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => dec(a.id)}
                        disabled={atFloor}
                        className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed"
                      >
                        <Minus size={14} />
                      </button>
                      <span className="w-6 text-center font-semibold">{qty}</span>
                      <button
                        type="button"
                        onClick={() => inc(a.id)}
                        disabled={lockedFood}
                        className="w-8 h-8 rounded-full border border-charcoal/15 flex items-center justify-center hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed"
                      >
                        <Plus size={14} />
                      </button>
                    </div>
                  </div>
                  {/* Soup bases for the hotpot package — required. */}
                  {showSoupPicker && (
                    <div className="mt-4 pt-4 border-t border-white/40">
                      <p className="text-sm font-semibold mb-1">
                        {locale === 'zh' ? '選擇湯底' : 'Select Soup Base'}
                        <span className="text-red-500 ml-1">*</span>
                      </p>
                      <p className="text-xs text-muted mb-3">
                        {locale === 'zh'
                          ? `計價人數（小童計 ½）${HOTPOT_TWO_SOUP_MIN_EQUIV} 位以下湯底三選一（可加購額外湯底，每個 +$${HOTPOT_EXTRA_SOUP_PRICE}）；${HOTPOT_TWO_SOUP_MIN_EQUIV} 位或以上可揀兩個，可以揀兩個一樣。`
                          : `Under ${HOTPOT_TWO_SOUP_MIN_EQUIV} charged guests (kids count ½): one of three (an extra soup base is +$${HOTPOT_EXTRA_SOUP_PRICE}); ${HOTPOT_TWO_SOUP_MIN_EQUIV}+: pick two, they can be the same.`}
                      </p>
                      <HotpotSoupPicker
                        slots={hotpotSlots}
                        value={hotpotSoupPicks}
                        onChange={(next) => setCart((prev) => withHotpotSoups(prev, next))}
                        locale={locale}
                      />
                      {!hotpotSoupOK && (
                        <p className="mt-3 text-xs text-rose-600 flex items-start gap-1">
                          <AlertCircle size={12} className="mt-0.5 shrink-0" />
                          {locale === 'zh'
                            ? (hotpotSlots > 1 ? `請揀齊 ${hotpotSlots} 個湯底` : '請揀湯底')
                            : (hotpotSlots > 1 ? `Please pick all ${hotpotSlots} soup bases` : 'Please pick a soup base')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Sticky diff summary */}
          <div className="glass-card p-6 sticky bottom-4 mt-6">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm text-ink-soft">{locale === 'zh' ? '原小計' : 'Original subtotal'}</span>
              <span className="text-sm">HK${booking.pricing.subtotal.toLocaleString()}</span>
            </div>
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm text-ink-soft">{locale === 'zh' ? '新小計' : 'New subtotal'}</span>
              <span className="text-sm font-semibold">HK${(isPackage ? booking.pricing.subtotal + subtotalDiff : (newPricing?.subtotal || 0)).toLocaleString()}</span>
            </div>
            {extraSoupOffset > 0 && (
              <div className="flex items-start justify-between gap-3 mb-3 text-emerald-700">
                <span className="text-xs leading-relaxed">
                  {locale === 'zh'
                    ? `計價人數滿 ${HOTPOT_TWO_SOUP_MIN_EQUIV} 位，火鍋套餐已包兩個湯底 — 之前加購湯底嘅費用已喺新小計入面抵銷（湯底照舊兩個）`
                    : `${HOTPOT_TWO_SOUP_MIN_EQUIV}+ charged guests: the hotpot package now includes two soup bases, so the extra soup base you paid for is offset in the new subtotal (you keep both soups)`}
                </span>
                <span className="text-sm font-semibold whitespace-nowrap">−HK${extraSoupOffset.toLocaleString()}</span>
              </div>
            )}
            <div className="flex items-center justify-between mb-4 pt-3 border-t border-white/40">
              <span className="font-bold">{locale === 'zh' ? '需補付' : 'Top-up'}</span>
              <span className="font-bold text-2xl text-gradient-pink">HK${subtotalDiff.toLocaleString()}</span>
            </div>
            {(booking.balanceDue ?? 0) > 0 && subtotalDiff > 0 && (
              <p className="text-xs text-ink-soft mb-3 flex items-start gap-1.5">
                <Info size={12} className="mt-0.5 shrink-0" />
                {locale === 'zh'
                  ? `加上現有未繳尾數 HK$${(booking.balanceDue || 0).toLocaleString()}，共需付 HK$${((booking.balanceDue || 0) + subtotalDiff).toLocaleString()}。`
                  : `Plus existing balance HK$${(booking.balanceDue || 0).toLocaleString()} = HK$${((booking.balanceDue || 0) + subtotalDiff).toLocaleString()} total.`}
              </p>
            )}
            <button
              onClick={handleSave}
              disabled={subtotalDiff <= 0 || submitting || !!timeConflict || !hotpotSoupOK}
              className="w-full py-3 rounded-xl bg-gradient-pink text-white font-bold text-base disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
              {subtotalDiff <= 0
                ? (locale === 'zh' ? '請先加項目' : 'Add items to continue')
                : timeConflict
                  ? (locale === 'zh' ? '請先解決時間衝突' : 'Resolve time conflict first')
                  : !hotpotSoupOK
                    ? (locale === 'zh' ? '請先揀火鍋湯底' : 'Choose the hotpot soup base first')
                    : (locale === 'zh' ? '確認並付款' : 'Save & Pay')}
            </button>
          </div>
        </div>
      </div>

      <CateringPickerModal
        open={cateringModalOpen}
        initial={cateringSelection}
        locale={locale}
        bookingDate={booking.date}
        bookingStartTime={booking.startTime}
        bookingEndTime={booking.endTime}
        onClose={() => setCateringModalOpen(false)}
        onSave={(sel) => {
          setCart((prev) => {
            const others = prev.filter((c) => c.id !== 'catering');
            return [...others, { id: 'catering', quantity: 1, options: sel }];
          });
          setCateringModalOpen(false);
        }}
        onRemove={() => {
          // Add-only: removing is allowed only if catering wasn't
          // already booked (i.e. it was added in this session).
          if (!bookedCatering) {
            setCart((prev) => prev.filter((c) => c.id !== 'catering'));
          }
          setCateringModalOpen(false);
        }}
      />
    </div>
  );
}
