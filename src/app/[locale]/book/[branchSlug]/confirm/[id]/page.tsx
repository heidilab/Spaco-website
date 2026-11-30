'use client';
import { useBookingRules } from '@/lib/bookingRulesClient';
import { useAddOnConfig } from '@/lib/addOnConfigClient';

import { adminApiFetch } from '@/lib/adminApiFetch';
import { paymentErrorMessage, isKnownPaymentError } from '@/lib/paymentErrors';

import { useEffect, useState } from 'react';
import { useLocale } from 'next-intl';
import { useParams } from 'next/navigation';
import { useRouter } from '@/i18n/routing';
import { useAuth } from '@/contexts/AuthContext';
import {
  getBooking, updateBookingRefundDetails, getUserProfile,
  POINTS_PER_HKD, pointsToHkd, hasSuccessfulBooking } from '@/lib/firestore';
import { doc, updateDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { findVenueNow, useVenueRegistryReady } from '@/lib/useRegistryVenue';
import { getPeakDay } from '@/lib/peakDays';
import { resolvePeakRule } from '@/lib/peakDayRules';
import { hotpotSoupSummary, isHotpotPackage } from '@/lib/hotpot';
import { findAddOn, getShishaFlavorLabel, calculatePricing, peakSurchargeOverrideOf, venueDrinksIncluded, isWithin2Days, shishaPrices,
} from '@/lib/pricing';
import { BookingRecord, RefundDetails } from '@/types';
import { adminDiscountAmount } from '@/lib/bookingMoney';
import { getMarketingChannelOptions, DEFAULT_CHANNEL_OPTIONS, OTHER_OPTION, type MarketingChannelOption } from '@/lib/marketingChannels';
import {
  loadBookingCheckoutDraft, saveBookingCheckoutDraft,
  type BookingCheckoutDraft,
} from '@/lib/bookingCheckoutDraft';
import { CalendarDays, Clock, Users, MapPin, ArrowRight, Sparkles, Tag, X as XIcon, Loader2, Check } from 'lucide-react';
import { motion } from 'framer-motion';

/** Build a transient BookingRecord-shaped object from a sessionStorage
 *  draft. The id is the sentinel 'new' so the rest of the page can branch
 *  on it; status / timestamps stay placeholder until the booking is
 *  materialized at the /payment/new step. */
function draftToBooking(
  draft: BookingCheckoutDraft,
  userId: string,
): BookingRecord {
  return {
    id: 'new',
    userId,
    whatsappPhone: draft.whatsappPhone,
    venueId: draft.venueId,
    branchSlug: draft.branchSlug,
    date: draft.date,
    startTime: draft.startTime,
    endTime: draft.endTime,
    endDate: draft.endDate,
    hours: draft.hours,
    guestCount: draft.guestCount,
    adultCount: draft.adultCount,
    childCount: draft.childCount,
    isWeekend: draft.isWeekend,
    addOns: draft.addOns,
    hasBYOFood: draft.hasBYOFood,
    pricing: draft.pricing,
    status: 'pending',
    paymentMethod: null,
    receiptUrl: null,
    depositRefund: null,
    refundDetails: draft.refundDetails,
    promoCode: draft.promoCode,
    promoCodeId: draft.promoCodeId,
    promoDiscount: draft.promoDiscount,
    promoFreeDrinksCost: draft.promoFreeDrinksCost,
    pointsUsed: draft.pointsUsed,
    pointsDiscount: draft.pointsDiscount,
    marketingChannel: draft.marketingChannel,
    marketingChannelOther: draft.marketingChannelOther,
    packageSlug: draft.packageSlug,
    decorationStyle: draft.decorationStyle,
    createdAt: null,
    updatedAt: null,
  } as unknown as BookingRecord;
}

export default function ConfirmBookingPage() {
  const locale = useLocale() as 'zh' | 'en';
  useAddOnConfig(); // 附加服務管理 (custom add-on names)
  useBookingRules(); // 預訂規則: deposit tiers, instalment
  const params = useParams();
  const router = useRouter();
  // Registry venues (HART) are not in the static list — load once so the
  // name and the drinks repricing below see them.
  useVenueRegistryReady();
  const { user, loading: authLoading } = useAuth();
  const bookingId = params.id as string;
  const slug = params.branchSlug as string;
  // 'new' is the sentinel for the draft-mode flow (booking has NOT been
  // written to Firestore yet — payload lives in sessionStorage). When the
  // customer picks a payment method on /payment/new, the booking is
  // materialized atomically. See lib/bookingCheckoutDraft.ts.
  const isDraft = bookingId === 'new';

  const [booking, setBooking] = useState<BookingRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Loyalty point redemption — points balance loaded from user profile.
  const [pointsBalance, setPointsBalance] = useState<number>(0);
  // Customer-chosen amount of HK$ to redeem (live state). Capped by both
  // their balance and the remaining payable amount.
  const [redeemHkd, setRedeemHkd] = useState<number>(0);

  // Marketing channel — required on the customer's FIRST booking.
  // First-time = the user has NO successful (paid) booking yet — Heidi's
  // rule: registering, clicking links, or abandoning an unpaid claim does
  // NOT make someone a repeat customer. (The old profile-flag check was
  // stamped pre-payment, so abandoned first attempts永久 mislabelled
  // customers as 老會員 and the question never got asked.)
  const [isFirstTime, setIsFirstTime] = useState<boolean>(false);
  const [marketingChannel, setMarketingChannel] = useState<string>('');
  const [marketingOther, setMarketingOther] = useState<string>('');
  // Channel options — admin-configurable (財務 → 來源渠道／佣金).
  const [channelOptions, setChannelOptions] = useState<MarketingChannelOption[]>(
    [...DEFAULT_CHANNEL_OPTIONS, OTHER_OPTION],
  );
  useEffect(() => {
    getMarketingChannelOptions().then(setChannelOptions).catch(() => {});
  }, []);

  // Promo code state — entered by customer; validated server-side.
  // Once validated, `applied` carries the resolved discount.
  const [promoInput, setPromoInput] = useState<string>('');
  const [promoChecking, setPromoChecking] = useState<boolean>(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [applied, setApplied] = useState<{
    codeId: string;
    code: string;
    type: 'percent' | 'cash' | 'free_drinks' | 'per_pax';
    amount: number;
    freeDrinks: boolean;
  } | null>(null);
  // True when applying a free_drinks promo auto-added the drinks add-on
  // (customer didn't have it). Clearing the promo must then REMOVE those
  // drinks + restore pricing — otherwise the drinks cost stays while the
  // discount vanishes and the customer is overcharged for them.
  const [promoAutoAddedDrinks, setPromoAutoAddedDrinks] = useState(false);

  // Refund details form state
  const [method, setMethod] = useState<'fps' | 'bank'>('fps');
  const [fpsIdentifier, setFpsIdentifier] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountHolderName, setAccountHolderName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.push('/');
      return;
    }

    if (isDraft) {
      // Draft mode — booking has not been written to Firestore yet. The
      // form payload lives in sessionStorage; we synthesize a fake
      // BookingRecord so the rest of the page renders as if it were a
      // real booking. If the sessionStorage is empty (customer landed
      // directly without filling the form), bounce them to the branch.
      const draft = loadBookingCheckoutDraft();
      if (!draft) {
        router.push(`/book/${slug}`);
        return;
      }
      const fake = draftToBooking(draft, user.uid);
      setBooking(fake);
      // Restore any confirm-stage fields previously saved on the draft.
      if (draft.refundDetails) {
        setMethod(draft.refundDetails.method);
        setFpsIdentifier(draft.refundDetails.fpsIdentifier || '');
        setBankName(draft.refundDetails.bankName || '');
        setAccountHolderName(draft.refundDetails.accountHolderName || '');
        setAccountNumber(draft.refundDetails.accountNumber || '');
      }
      if (draft.pointsDiscount && draft.pointsDiscount > 0) setRedeemHkd(draft.pointsDiscount);
      if (draft.promoCode && draft.promoCodeId) {
        setPromoInput(draft.promoCode);
        setApplied({
          codeId: draft.promoCodeId,
          code: draft.promoCode,
          type: 'cash',
          amount: draft.promoDiscount || 0,
          freeDrinks: !!draft.promoFreeDrinksCost,
        });
      }
      getUserProfile(user.uid)
        .then((profile) => {
          if (profile) {
            const p = profile as { loyaltyPoints?: number };
            setPointsBalance(p.loyaltyPoints || 0);
          }
        })
        .catch(() => {});
      // First-time judged by REAL successful bookings, not profile flags.
      hasSuccessfulBooking(user.uid)
        .then((ok) => setIsFirstTime(!ok))
        .catch(() => setIsFirstTime(true))
        .finally(() => setLoading(false));
      return;
    }

    // Existing-booking mode (claim flow / resume payment).
    Promise.all([
      getBooking(bookingId),
      getUserProfile(user.uid).catch(() => null),
    ])
      .then(async ([b, profile]) => {
        if (!b) {
          setError(locale === 'zh' ? '找不到預訂記錄' : 'Booking not found');
        } else if (b.userId !== user.uid) {
          setError(locale === 'zh' ? '無權查看此預訂' : 'Not authorized to view this booking');
        } else {
          setBooking(b);
          if (b.refundDetails) {
            setMethod(b.refundDetails.method);
            setFpsIdentifier(b.refundDetails.fpsIdentifier || '');
            setBankName(b.refundDetails.bankName || '');
            setAccountHolderName(b.refundDetails.accountHolderName || '');
            setAccountNumber(b.refundDetails.accountNumber || '');
          }
          // Restore previous redemption if the user came back to this page.
          if (b.pointsDiscount && b.pointsDiscount > 0) setRedeemHkd(b.pointsDiscount);
          // Restore promo code if previously applied.
          if (b.promoCode && b.promoCodeId) {
            setPromoInput(b.promoCode);
            setApplied({
              codeId: b.promoCodeId,
              code: b.promoCode,
              type: 'cash', // placeholder; real type recovered if user re-checks
              amount: b.promoDiscount || 0,
              freeDrinks: !!b.promoFreeDrinksCost,
            });
          }
        }
        if (profile) {
          const p = profile as { loyaltyPoints?: number };
          setPointsBalance(p.loyaltyPoints || 0);
        }
        // First-time = no SUCCESSFUL (paid) booking yet. Falls back to
        // asking on error — better to ask twice than mislabel 老會員.
        try {
          setIsFirstTime(!(await hasSuccessfulBooking(user.uid)));
        } catch {
          setIsFirstTime(true);
        }
      })
      .finally(() => setLoading(false));
  }, [bookingId, user, authLoading, router, locale, slug, isDraft]);

  if (authLoading || loading) {
    return (
      <div className="pt-28 min-h-screen flex items-center justify-center">
        <div className="animate-pulse text-ink-soft">Loading...</div>
      </div>
    );
  }

  if (error || !booking) {
    return (
      <div className="pt-28 min-h-screen flex items-center justify-center">
        <p className="text-rose-500">{error || 'Error'}</p>
      </div>
    );
  }

  const venue = findVenueNow(booking.venueId);
  const venueName = venue?.name[locale] || booking.branchSlug;
  const securityDeposit = booking.pricing.securityDeposit ?? 0;

  // Promo discount reduces the *effective subtotal*. Deposit (% rule)
  // is recomputed from the new subtotal so the customer pays less both
  // upfront and on balance, proportionally.
  const promoDiscount = applied?.amount || 0;
  // Staff 折扣優惠 from a CS link — deducted exactly like the promo so the
  // deposit recomputed here never drops the deal.
  const adminDiscountHkd = adminDiscountAmount(booking);
  const effectiveSubtotal = Math.max(0, booking.pricing.subtotal - promoDiscount - adminDiscountHkd);
  const effectiveGrandTotal = effectiveSubtotal + securityDeposit;
  const isFullPayment = effectiveGrandTotal <= 10000 || isWithin2Days(booking.date);
  const effectiveDeposit = isFullPayment
    ? effectiveGrandTotal
    : Math.round(effectiveGrandTotal * 0.5);
  const balanceDue = Math.max(0, effectiveGrandTotal - effectiveDeposit);

  // Redemption math — applied AFTER promo. Keep at least HK$1 charged.
  const maxRedeemHkd = Math.min(pointsToHkd(pointsBalance), Math.max(0, effectiveDeposit - 1));
  const clampedRedeem = Math.max(0, Math.min(redeemHkd, maxRedeemHkd));
  const pointsUsed = clampedRedeem * POINTS_PER_HKD;
  const dueNow = effectiveDeposit - clampedRedeem;

  const refundReady =
    method === 'fps'
      ? fpsIdentifier.trim().length > 0
      : bankName.trim().length > 0 &&
        accountHolderName.trim().length > 0 &&
        accountNumber.trim().length > 0;

  // Marketing channel must be selected on first-time bookings, and if
  // 'other' is picked the free-text detail must be non-empty.
  const marketingReady = !isFirstTime || (
    !!marketingChannel && (marketingChannel !== 'other' || marketingOther.trim().length > 0)
  );

  /** Remove the drinks add-on that a free_drinks promo auto-added, and
   *  restore pricing — the inverse of the auto-add in handleApplyPromo. */
  async function removeAutoAddedDrinks() {
    if (!booking) return;
    // Package bookings are flat-priced — never recompute per-head here,
    // it would clobber pkg.price with calculatePricing's per-head math
    // (#m4Dg9Gb0: $6,800 birthday package overwritten to $2,610).
    if (booking.packageSlug || booking.draftId) return;
    const venue = findVenueNow(booking.venueId);
    if (!venue) return;
    const newAddOns = (booking.addOns || []).filter((a) => a.id !== 'drinks');
    // Keep the 特別日子 surcharge inside baseCharge when repricing —
    // dropping the 7th arg here would silently strip it.
    const peakRule = resolvePeakRule(await getPeakDay(booking.date), booking.venueId);
    const newPricing = calculatePricing(
      venue, booking.isWeekend, booking.hours, booking.guestCount, newAddOns, booking.childCount,
      peakRule?.surchargePerHead || 0, peakSurchargeOverrideOf(booking), undefined, booking.date,
    );
    if (isDraft) {
      const draft = loadBookingCheckoutDraft();
      if (draft) {
        saveBookingCheckoutDraft({
          ...draft,
          addOns: newAddOns,
          pricing: {
            ...draft.pricing,
            baseCharge: newPricing.baseCharge,
            addOnTotal: newPricing.addOnTotal,
            subtotal: newPricing.subtotal,
          },
        });
      }
      setBooking((b) => b ? ({
        ...b,
        addOns: newAddOns,
        pricing: {
          ...b.pricing,
          baseCharge: newPricing.baseCharge,
          addOnTotal: newPricing.addOnTotal,
          subtotal: newPricing.subtotal,
        },
      }) : b);
    } else {
      setBooking(b => b ? ({ ...b, addOns: newAddOns, pricing: { ...b.pricing,
        baseCharge: newPricing.baseCharge, addOnTotal: newPricing.addOnTotal, subtotal: newPricing.subtotal } }) : b);
    }
  }

  async function handleApplyPromo() {
    // CS-issued prices remain immutable; package promos use the flat subtotal.
    if (booking?.draftId) return;
    // Re-applying replaces any prior auto-add; reset the flag so a
    // non-free-drinks code doesn't inherit a stale "true".
    setPromoAutoAddedDrinks(false);
    const code = promoInput.trim().toUpperCase();
    if (!code) return;
    setPromoChecking(true);
    setPromoError(null);
    try {
      // Compute the drinks portion as if it were already in the cart —
      // for `free_drinks` codes we'll auto-add the drinks add-on below
      // even if the customer hadn't picked it themselves.
      //
      // MUST match pricing.ts's adultEquivalent formula exactly
      // (adults = guestCount − childCount; equiv = adults + 0.5·children)
      // so the promo amount equals the drinks line item. Previously this
      // read `adultCount ?? guestCount` which diverged when admin edited
      // a booking's guestCount without touching adultCount:
      // #jMW2skDl was bumped from 7 → 12 pax, drinks recalc'd to
      // 12 × \$25 = \$300, but promo stuck at adultCount=7 × \$25 = \$175.
      // Net result: customer charged \$125 for "free" drinks.
      const guestCount = booking?.guestCount ?? 0;
      const childCount = booking?.childCount ?? 0;
      const adults = Math.max(0, guestCount - childCount);
      const adultEquiv = adults + 0.5 * childCount;
      const venueIncludesDrinksFree = booking
        ? venueDrinksIncluded(findVenueNow(booking.venueId), booking.venueId)
        : false;
      const projectedDrinksCost = booking?.packageSlug || venueIncludesDrinksFree
        ? 0
        : Math.round(25 * adultEquiv);

      const res = await fetch('/api/promo/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          subtotal: booking?.pricing.subtotal,
          baseCharge: booking?.pricing.baseCharge,
          adultEquiv: adultEquiv || 1,
          drinksCost: projectedDrinksCost,
          userId: user?.uid,
          venueId: booking?.venueId, date: booking?.date, endDate: booking?.endDate, packageSlug: booking?.packageSlug,
        }),
      });
      const data = await res.json();
      if (!data.valid) {
        const reason = data.reason as string;
        const msg = (() => {
          if (reason === 'not_found') return locale === 'zh' ? '優惠碼不存在' : 'Code not found';
          if (reason === 'disabled') return locale === 'zh' ? '此優惠碼已暫停' : 'Code disabled';
          if (reason === 'not_started') return locale === 'zh' ? `優惠由 ${data.startDate} 開始` : `Starts ${data.startDate}`;
          if (reason === 'expired') return locale === 'zh' ? `優惠已於 ${data.endDate} 結束` : `Expired ${data.endDate}`;
          if (reason === 'min_subtotal') return locale === 'zh' ? `需滿 HK$${data.minSubtotal} 先可用` : `Min subtotal HK$${data.minSubtotal}`;
          if (reason === 'excluded_date') return locale === 'zh' ? '此優惠碼不適用於所選活動日期' : 'Code not valid on these event dates';
          if (reason === 'wrong_package') return locale === 'zh' ? '此優惠碼不適用於所選套餐／訂場類型' : 'Code not valid for this package or booking type';
          if (reason === 'missing_booking_context') return locale === 'zh' ? '請先確認活動日期' : 'Confirm event dates first';
          if (reason === 'wrong_venue') return locale === 'zh' ? '此優惠碼唔適用於依間分店' : 'Code not valid at this branch';
          if (reason === 'sold_out') return locale === 'zh' ? '優惠碼已用完' : 'Code sold out';
          if (reason === 'per_user_limit') return locale === 'zh' ? `你已用過呢個 code（每人限 ${data.perUserLimit} 次）` : `You've already used this code (limit ${data.perUserLimit})`;
          // Surface the raw reason so unknown branches give us a debug trail
          // instead of the opaque "Invalid code" message.
          return locale === 'zh'
            ? `優惠碼無效（${reason || 'unknown'}${data.error ? `: ${data.error}` : ''}）`
            : `Invalid code (${reason || 'unknown'}${data.error ? `: ${data.error}` : ''})`;
        })();
        setApplied(null);
        setPromoError(msg);
        return;
      }
      // If the promo grants free drinks but the customer hadn't added the
      // drinks add-on themselves, auto-add it to the booking now — the
      // promo discount covers the cost so the net charge is unchanged.
      // Venues that already include drinks (TST) are skipped because
      // there's nothing to add.
      let finalApplied = {
        codeId: data.codeId,
        code: data.code,
        type: data.type,
        amount: data.amount,
        freeDrinks: data.freeDrinks,
      };
      if (
        data.freeDrinks
        && booking
        && !booking.packageSlug
        && !venueDrinksIncluded(findVenueNow(booking.venueId), booking.venueId)
        && !booking.addOns?.some((a) => a.id === 'drinks')
      ) {
        const venue = findVenueNow(booking.venueId);
        if (venue) {
          const newAddOns = [...(booking.addOns || []), { id: 'drinks', quantity: 1 }];
          const peakRule = resolvePeakRule(await getPeakDay(booking.date), booking.venueId);
          const newPricing = calculatePricing(
            venue,
            booking.isWeekend,
            booking.hours,
            booking.guestCount,
            newAddOns,
            booking.childCount,
            peakRule?.surchargePerHead || 0, peakSurchargeOverrideOf(booking), undefined, booking.date,
          );
          if (isDraft) {
            // Draft mode — patch the sessionStorage draft and local state
            // directly, no Firestore write. Mirrors the same shape the
            // existing-mode branch would have re-fetched from getBooking.
            const draft = loadBookingCheckoutDraft();
            if (draft) {
              const patched: BookingCheckoutDraft = {
                ...draft,
                addOns: newAddOns,
                pricing: {
                  ...draft.pricing,
                  baseCharge: newPricing.baseCharge,
                  addOnTotal: newPricing.addOnTotal,
                  subtotal: newPricing.subtotal,
                },
              };
              saveBookingCheckoutDraft(patched);
              setBooking((b) => b ? ({
                ...b,
                addOns: newAddOns,
                pricing: {
                  ...b.pricing,
                  baseCharge: newPricing.baseCharge,
                  addOnTotal: newPricing.addOnTotal,
                  subtotal: newPricing.subtotal,
                },
              }) : b);
            }
          } else {
            setBooking(b => b ? ({ ...b, addOns: newAddOns, pricing: { ...b.pricing,
              baseCharge: newPricing.baseCharge, addOnTotal: newPricing.addOnTotal, subtotal: newPricing.subtotal } }) : b);
          }
          // The promo's discount tracks the actual drinks cost we just added.
          const drinksCost = Math.round(25 * adultEquiv);
          finalApplied = { ...finalApplied, amount: drinksCost };
          setPromoAutoAddedDrinks(true);
        }
      }
      setApplied(finalApplied);
      setPromoError(null);
    } catch {
      setPromoError(locale === 'zh' ? '驗證失敗，請重試' : 'Validation failed');
    } finally {
      setPromoChecking(false);
    }
  }

  async function handleClearPromo() {
    // If applying this promo auto-added the drinks add-on, take it back
    // out so the customer isn't left paying for drinks they only got
    // because of the (now-removed) free-drinks discount.
    if (promoAutoAddedDrinks) {
      await removeAutoAddedDrinks();
      setPromoAutoAddedDrinks(false);
    }
    setApplied(null);
    setPromoInput('');
    setPromoError(null);
  }

  async function handleProceed() {
    if (!refundReady || !booking) return;
    setSubmitting(true);
    try {
      const refundDetails: RefundDetails =
        method === 'fps'
          ? { method: 'fps', fpsIdentifier: fpsIdentifier.trim() }
          : {
              method: 'bank',
              bankName: bankName.trim(),
              accountHolderName: accountHolderName.trim(),
              accountNumber: accountNumber.trim(),
            };

      if (isDraft) {
        // Draft mode — write everything onto the sessionStorage draft and
        // hand off to /payment/new, which is responsible for picking a
        // payment method and *only then* materializing the booking in
        // Firestore. Nothing is persisted server-side at this step.
        const existing = loadBookingCheckoutDraft();
        if (!existing) {
          throw new Error('Draft expired — please redo your booking.');
        }
        const marketingValue: string | undefined =
          isFirstTime && marketingChannel
            ? marketingChannel
            : !isFirstTime
              ? 'loyalty_member'
              : undefined;
        // Snapshot the display label for admin-configured (non-built-in)
        // ids so reports stay readable after the option list changes.
        const marketingLabel = isFirstTime && marketingChannel
          ? channelOptions.find((o) => o.id === marketingChannel)?.zh
          : undefined;
        // Recompute pricing.deposit to reflect the promo discount so
        // /payment/new + Stripe see the right amount.
        const patchedDraft: BookingCheckoutDraft = {
          ...existing,
          refundDetails,
          pricing: { ...existing.pricing, deposit: effectiveDeposit },
          ...(applied?.code ? { promoCode: applied.code } : {}),
          ...(applied?.codeId ? { promoCodeId: applied.codeId } : {}),
          ...(applied?.amount ? { promoDiscount: applied.amount } : {}),
          ...(applied?.freeDrinks && applied.amount
            ? { promoFreeDrinksCost: applied.amount }
            : {}),
          ...(pointsUsed > 0 ? { pointsUsed } : {}),
          ...(clampedRedeem > 0 ? { pointsDiscount: clampedRedeem } : {}),
          ...(marketingValue ? { marketingChannel: marketingValue } : {}),
          ...(marketingLabel ? { marketingChannelLabel: marketingLabel } : {}),
          ...(isFirstTime && marketingChannel === 'other' && marketingOther.trim()
            ? { marketingChannelOther: marketingOther.trim() }
            : {}),
          effectiveDeposit,
          effectiveBalanceDue: balanceDue,
        };
        saveBookingCheckoutDraft(patchedDraft);

        // Persist the firstBookingChannel onto the user profile now so
        // repeat bookings auto-tag as 'loyalty_member' even if the
        // customer abandons checkout halfway.
        if (isFirstTime && marketingChannel && user) {
          const profilePatch: Record<string, unknown> = {
            firstBookingChannel: marketingChannel,
          };
          if (marketingChannel === 'other') {
            profilePatch.firstBookingChannelOther = marketingOther.trim();
          }
          try { await updateDoc(doc(db, 'users', user.uid), profilePatch); }
          catch { /* non-blocking */ }
        }

        router.push(`/book/${slug}/payment/new`);
        return;
      }

      // Existing-booking mode (claim flow / resume payment) — write
      // directly to Firestore on the live booking row.
      await updateBookingRefundDetails(booking.id, refundDetails);
      // Persist promo + points redemption + recomputed deposit.
      const bookingPatch: Record<string, unknown> = {
        promoCode: applied?.code || null,
        promoCodeId: applied?.codeId || null,
        promoDiscount: applied?.amount || null,
        promoFreeDrinksCost: applied?.freeDrinks ? applied.amount : null,
        pointsUsed: pointsUsed > 0 ? pointsUsed : null,
        pointsDiscount: clampedRedeem > 0 ? clampedRedeem : null,
        // Recompute deposit / balance to reflect promo discount so the
        // payment page + Stripe webhook see the right amounts.
        'pricing.deposit': effectiveDeposit,
        balanceDue,
      };

      // Marketing channel — first-time customers picked an answer;
      // repeat customers auto-tag as 'loyalty_member'.
      if (isFirstTime && marketingChannel) {
        bookingPatch.marketingChannel = marketingChannel;
        // Snapshot the display label for custom (admin-configured) ids.
        const optLabel = channelOptions.find((o) => o.id === marketingChannel)?.zh;
        if (optLabel) bookingPatch.marketingChannelLabel = optLabel;
        if (marketingChannel === 'other') {
          bookingPatch.marketingChannelOther = marketingOther.trim();
        }
        // Persist to user profile so subsequent bookings auto-tag.
        if (user) {
          const profilePatch: Record<string, unknown> = {
            firstBookingChannel: marketingChannel,
          };
          if (marketingChannel === 'other') profilePatch.firstBookingChannelOther = marketingOther.trim();
          await updateDoc(doc(db, 'users', user.uid), profilePatch);
        }
      } else if (!isFirstTime) {
        bookingPatch.marketingChannel = 'loyalty_member';
      }

      const confirmation = await adminApiFetch(`/api/bookings/${booking.id}/confirm`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bookingPatch),
      });
      if (!confirmation.ok) {
        const result = await confirmation.json();
        throw new Error(result.error || 'CONFIRM_FAILED');
      }
      router.push(`/book/${slug}/payment/${booking.id}`);
    } catch (err) {
      console.error(err);
      // Server codes (PAYMENT_ALREADY_STARTED, BOOKING_NOT_EDITABLE, promo
      // limits…) get their specific wording; anything else stays generic.
      const code = err instanceof Error ? err.message : '';
      setError(isKnownPaymentError(code)
        ? paymentErrorMessage(code, locale)
        : (locale === 'zh' ? '儲存失敗，請重試' : 'Save failed, please retry'));
      setSubmitting(false);
    }
  }

  return (
    <div className="pt-28 pb-20 relative overflow-hidden">
      <div className="orb orb-pink animate-float-slow" style={{ width: 280, height: 280, top: '-60px', right: '-60px', opacity: 0.4 }} />
      <div className="max-content mx-auto px-6 md:px-12 lg:px-20 relative z-10">
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="max-w-2xl mx-auto space-y-6">
          <div>
            <h1 className="text-heading font-display">
              <span className="text-gradient-pink">{locale === 'zh' ? '確認預約' : 'Confirm Booking'}</span>
            </h1>
            <p className="text-ink-soft mt-2 text-sm">
              {locale === 'zh' ? '請核對預約明細並填寫按金退款資料。' : 'Review your booking and fill in the deposit refund details.'}
            </p>
          </div>

          {/* Booking summary */}
          <div className="glass-card p-7 space-y-4">
            <h2 className="font-bold text-lg flex items-center gap-2">
              <CalendarDays size={18} className="text-accent" />
              {locale === 'zh' ? '預約明細' : 'Booking Details'}
            </h2>
            <Row icon={<MapPin size={14} />} label={locale === 'zh' ? '場地' : 'Venue'} value={venueName} />
            <Row icon={<CalendarDays size={14} />} label={locale === 'zh' ? '日期' : 'Date'} value={booking.date} />
            <Row icon={<Clock size={14} />} label={locale === 'zh' ? '時間' : 'Time'} value={`${booking.startTime} – ${booking.endTime} (${booking.hours} ${locale === 'zh' ? '小時' : 'hrs'})`} />
            <Row
              icon={<Users size={14} />}
              label={locale === 'zh' ? '人數' : 'Guests'}
              value={
                (booking.childCount ?? 0) > 0
                  ? (locale === 'zh'
                      ? `${booking.guestCount} 人 (${booking.adultCount ?? booking.guestCount} 成人 + ${booking.childCount} 小童)`
                      : `${booking.guestCount} pax (${booking.adultCount ?? booking.guestCount} adults + ${booking.childCount} kids)`)
                  : booking.guestCount > 0 ? `${booking.guestCount} ${locale === 'zh' ? '人' : 'pax'}` : '—'
              }
            />
            {booking.addOns.length > 0 && (
              <div className="pt-2 border-t border-white/40 space-y-1">
                <p className="text-xs text-ink-soft">{locale === 'zh' ? '附加服務' : 'Add-ons'}</p>
                {booking.addOns.map((a) => {
                  const meta = findAddOn(a.id);
                  return (
                    <div key={a.id} className="text-sm">
                      <p>
                        • {meta?.name[locale] || a.options?.customName || a.id} {a.quantity > 1 ? `× ${a.quantity}` : ''}
                      </p>
                      {isHotpotPackage(a.id) && hotpotSoupSummary(a.options?.soupBases, locale) && (
                        <p className="text-xs text-ink-soft pl-3 mt-0.5">
                          {locale === 'zh' ? '湯底：' : 'Soup base: '}{hotpotSoupSummary(a.options?.soupBases, locale)}
                        </p>
                      )}
                      {a.id === 'shisha' && (
                        <p className="text-xs text-ink-soft pl-3 mt-0.5">
                          {(() => {
                            const pipes = a.options?.pipes ?? Math.min(2, a.quantity);
                            return locale === 'zh'
                              ? `${pipes} 支水煙 / ${a.quantity} 個煙頭`
                              : `${pipes} pipe${pipes > 1 ? 's' : ''} / ${a.quantity} head${a.quantity > 1 ? 's' : ''}`;
                          })()}
                        </p>
                      )}
                      {a.id === 'shisha' && a.options?.flavors && a.options.flavors.length > 0 && (
                        <p className="text-xs text-ink-soft pl-3 mt-0.5">
                          {a.options.flavors.map((f, i) => (
                            <span key={i}>
                              #{i + 1} {getShishaFlavorLabel(f, locale)}
                              {i < a.options!.flavors!.length - 1 ? '、' : ''}
                            </span>
                          ))}
                        </p>
                      )}
                      {a.id === 'shisha' && a.options?.staffSetup && (
                        <p className="text-xs text-ink-soft pl-3">
                          {locale === 'zh' ? `+ 員工協助 setup (HK$${shishaPrices().staffSetup})` : `+ Staff setup help (HK$${shishaPrices().staffSetup})`}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="pt-3 border-t border-white/40 space-y-1.5">
              <div className="flex justify-between text-sm">
                <span className="text-ink-soft">{locale === 'zh' ? '小計' : 'Subtotal'}</span>
                <span>HK${booking.pricing.subtotal.toLocaleString()}</span>
              </div>
              {applied && applied.amount > 0 && (
                <div className="flex justify-between text-sm text-emerald-700">
                  <span>− {locale === 'zh' ? '優惠碼' : 'Promo'} <span className="font-mono text-xs">{applied.code}</span></span>
                  <span>−HK${applied.amount.toLocaleString()}</span>
                </div>
              )}
              {adminDiscountHkd > 0 && (
                <div className="flex justify-between text-sm text-emerald-700">
                  <span>− 🎁 {locale === 'zh' ? '折扣優惠' : 'Discount'}{booking.adminDiscount?.note ? ` (${booking.adminDiscount.note})` : ''}</span>
                  <span>−HK${adminDiscountHkd.toLocaleString()}</span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-ink-soft">{locale === 'zh' ? '按金（活動後退還）' : 'Security deposit (refunded after event)'}</span>
                <span>HK${securityDeposit.toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-sm font-semibold pt-1.5 border-t border-white/40">
                <span>{locale === 'zh' ? '總計' : 'Grand total'}</span>
                <span>HK${effectiveGrandTotal.toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-ink-soft">
                  {isFullPayment
                    ? (locale === 'zh' ? '應付（全數）' : 'Due now (full)')
                    : (locale === 'zh' ? '應付（50%）' : 'Due now (50%)')}
                </span>
                <span className="font-medium">HK${effectiveDeposit.toLocaleString()}</span>
              </div>
              {clampedRedeem > 0 && (
                <div className="flex justify-between text-sm text-pink">
                  <span>− {locale === 'zh' ? '積分抵扣' : 'Points redemption'}</span>
                  <span>−HK${clampedRedeem.toLocaleString()}</span>
                </div>
              )}
              <div className="flex justify-between text-base pt-2 border-t border-white/40">
                <span className="text-ink-soft font-semibold">
                  {locale === 'zh' ? '即時應付' : 'Pay now'}
                </span>
                <span className="font-bold text-gradient-pink text-xl">
                  HK${dueNow.toLocaleString()}
                </span>
              </div>
              {!isFullPayment && (
                <div className="flex justify-between text-xs text-amber-700 bg-amber-50 p-2 rounded mt-1">
                  <span>{locale === 'zh' ? '尾數（活動前 2 日繳清）' : 'Balance (due 2 days before event)'}</span>
                  <span className="font-semibold">HK${balanceDue.toLocaleString()}</span>
                </div>
              )}
            </div>
          </div>

          {/* Promo code — hidden for package bookings (flat price, drinks
           *  already included; the free_drinks auto-add path would clobber
           *  the package price with per-head math). */}
          {!booking.draftId && (
          <div className="glass-card p-7 space-y-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-gradient-warm flex items-center justify-center text-white shrink-0">
                <Tag size={18} />
              </div>
              <div className="flex-1">
                <h2 className="font-bold text-lg">{locale === 'zh' ? '優惠碼' : 'Promo Code'}</h2>
                <p className="text-xs text-ink-soft mt-1">
                  {locale === 'zh' ? '輸入優惠碼可獲折扣（不影響按金）。' : 'Enter a code for a discount (does not affect the security deposit).'}
                </p>
              </div>
            </div>

            {applied ? (
              <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                <div>
                  <p className="font-mono font-bold text-emerald-700">{applied.code}</p>
                  <p className="text-xs text-emerald-600 mt-0.5">
                    {locale === 'zh' ? `已減 HK$${applied.amount.toLocaleString()}` : `−HK$${applied.amount.toLocaleString()} applied`}
                    {applied.freeDrinks && (locale === 'zh' ? '（飲品免費）' : ' (free drinks)')}
                  </p>
                </div>
                <button
                  onClick={handleClearPromo}
                  className="w-8 h-8 rounded-full bg-white/70 hover:bg-white text-ink-soft flex items-center justify-center"
                >
                  <XIcon size={14} />
                </button>
              </div>
            ) : (
              <>
                <div className="flex gap-2">
                  <input
                    value={promoInput}
                    onChange={(e) => setPromoInput(e.target.value)}
                    placeholder="WELCOME10"
                    className="flex-1 px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 font-mono uppercase"
                    onKeyDown={(e) => e.key === 'Enter' && handleApplyPromo()}
                  />
                  <button
                    onClick={handleApplyPromo}
                    disabled={!promoInput.trim() || promoChecking}
                    className="px-4 py-2 rounded-xl bg-gradient-pink text-white text-sm font-semibold disabled:opacity-40 flex items-center gap-1.5"
                  >
                    {promoChecking ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                    {locale === 'zh' ? '應用' : 'Apply'}
                  </button>
                </div>
                {promoError && (
                  <p className="text-xs text-rose-600">{promoError}</p>
                )}
              </>
            )}
          </div>
          )}

          {/* Loyalty point redemption */}
          {pointsBalance > 0 && (
            <div className="glass-card p-7 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-2xl bg-gradient-pink flex items-center justify-center text-white shrink-0">
                  <Sparkles size={18} />
                </div>
                <div className="flex-1">
                  <h2 className="font-bold text-lg">{locale === 'zh' ? '用積分抵扣' : 'Redeem Loyalty Points'}</h2>
                  <p className="text-xs text-ink-soft mt-1">
                    {locale === 'zh'
                      ? `你有 ${pointsBalance.toLocaleString()} 分（= HK$${pointsToHkd(pointsBalance).toLocaleString()}）。${POINTS_PER_HKD} 分 = HK$1。`
                      : `You have ${pointsBalance.toLocaleString()} pts (= HK$${pointsToHkd(pointsBalance).toLocaleString()}). ${POINTS_PER_HKD} pts = HK$1.`}
                  </p>
                </div>
              </div>

              {maxRedeemHkd === 0 ? (
                <p className="text-sm text-ink-soft">
                  {locale === 'zh' ? '今次預訂金額太細，未夠用積分。' : 'Booking amount too small to redeem points.'}
                </p>
              ) : (
                <>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-ink-soft">
                        {locale === 'zh' ? '想用幾多 HK$？' : 'Redeem how much?'}
                      </span>
                      <span className="font-bold text-pink">
                        HK${clampedRedeem.toLocaleString()}{' '}
                        <span className="text-xs text-ink-soft font-normal">
                          ({pointsUsed.toLocaleString()} {locale === 'zh' ? '分' : 'pts'})
                        </span>
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={maxRedeemHkd}
                      step={1}
                      value={clampedRedeem}
                      onChange={(e) => setRedeemHkd(parseInt(e.target.value, 10) || 0)}
                      className="w-full accent-pink"
                    />
                    <div className="flex items-center justify-between text-xs text-ink-soft">
                      <span>HK$0</span>
                      <span>{locale === 'zh' ? `上限 HK$${maxRedeemHkd.toLocaleString()}` : `Max HK$${maxRedeemHkd.toLocaleString()}`}</span>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setRedeemHkd(0)}
                      className="px-3 py-1.5 rounded-pill text-xs bg-white/70 border border-charcoal/15 hover:bg-white"
                    >
                      {locale === 'zh' ? '清除' : 'Clear'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRedeemHkd(maxRedeemHkd)}
                      className="px-3 py-1.5 rounded-pill text-xs bg-pink/10 text-pink border border-pink/20 hover:bg-pink/20"
                    >
                      {locale === 'zh' ? `用盡 (HK$${maxRedeemHkd.toLocaleString()})` : `Max (HK$${maxRedeemHkd.toLocaleString()})`}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Refund form */}
          <div className="glass-card p-7 space-y-4">
            <div>
              <h2 className="font-bold text-lg">{locale === 'zh' ? '按金退款資料' : 'Deposit Refund Details'}</h2>
              <p className="text-xs text-ink-soft mt-1">
                {locale === 'zh'
                  ? '活動結束後 24 小時內，按金（如無扣減）會用以下方式退回。'
                  : 'Within 24 hours after the event, the security deposit (less any deductions) will be refunded via the method below.'}
              </p>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMethod('fps')}
                className={`flex-1 py-2.5 rounded-lg border text-sm font-medium ${method === 'fps' ? 'border-accent bg-accent/10 text-accent' : 'border-charcoal/15 text-ink-soft'}`}
              >
                FPS {locale === 'zh' ? '轉數快' : ''}
              </button>
              <button
                type="button"
                onClick={() => setMethod('bank')}
                className={`flex-1 py-2.5 rounded-lg border text-sm font-medium ${method === 'bank' ? 'border-accent bg-accent/10 text-accent' : 'border-charcoal/15 text-ink-soft'}`}
              >
                {locale === 'zh' ? '銀行轉賬' : 'Bank transfer'}
              </button>
            </div>

            {method === 'fps' ? (
              <Field
                label={locale === 'zh' ? '電話號碼 / 轉數快 ID / Email' : 'Phone / FPS ID / Email'}
                value={fpsIdentifier}
                onChange={setFpsIdentifier}
                placeholder={locale === 'zh' ? '+852 9XXXXXXX 或 ID 或 email' : '+852 9XXXXXXX, ID, or email'}
              />
            ) : (
              <>
                <Field
                  label={locale === 'zh' ? '銀行名稱' : 'Bank name'}
                  value={bankName}
                  onChange={setBankName}
                  placeholder={locale === 'zh' ? '例：HSBC、東亞銀行' : 'e.g. HSBC, BEA Bank'}
                />
                <Field
                  label={locale === 'zh' ? '戶口持有人英文全名' : 'Account holder English name'}
                  value={accountHolderName}
                  onChange={setAccountHolderName}
                  placeholder={'CHAN TAI MAN'}
                />
                <Field
                  label={locale === 'zh' ? '戶口號碼' : 'Account number'}
                  value={accountNumber}
                  onChange={setAccountNumber}
                  placeholder={'XXX-XXX-XXXXXXXX'}
                />
              </>
            )}
          </div>

          {/* Marketing channel — first-time customers only.
           *  Required field; admin uses this to track acquisition.
           *  Repeat customers auto-tag as 'loyalty_member' silently. */}
          {isFirstTime && (
            <div className="glass-card p-7 space-y-4">
              <div>
                <h2 className="font-bold text-lg">
                  {locale === 'zh' ? '請問你係喺邊度知道我哋？' : 'How did you hear about us?'}
                  <span className="text-rose-500 ml-1">*</span>
                </h2>
                <p className="text-xs text-ink-soft mt-1">
                  {locale === 'zh'
                    ? '只問新會員一次。呢個資料用嚟改善我哋嘅推廣，唔會公開。'
                    : 'Asked once on your first booking. Used internally to improve our marketing.'}
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {channelOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setMarketingChannel(opt.id)}
                    className={`px-3 py-2.5 rounded-xl border text-sm font-medium transition-all ${
                      marketingChannel === opt.id
                        ? 'border-accent bg-accent/10 text-accent'
                        : 'border-charcoal/10 bg-white/60 text-ink hover:border-charcoal/25'
                    }`}
                  >
                    {opt[locale]}
                  </button>
                ))}
              </div>

              {marketingChannel === 'other' && (
                <div>
                  <label className="block text-xs text-ink-soft mb-1.5">
                    {locale === 'zh' ? '請說明 *' : 'Please specify *'}
                  </label>
                  <input
                    value={marketingOther}
                    onChange={(e) => setMarketingOther(e.target.value)}
                    placeholder={locale === 'zh' ? '例：商場 / 巴士廣告' : 'e.g. mall / bus ad'}
                    className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                  />
                </div>
              )}
            </div>
          )}

          {error && <p className="text-sm text-rose-500 text-center">{error}</p>}

          <button
            disabled={!refundReady || !marketingReady || submitting}
            onClick={handleProceed}
            className="w-full bg-accent text-white py-4 rounded-xl font-bold text-lg hover:bg-accent/90 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitting
              ? (locale === 'zh' ? '處理中…' : 'Processing…')
              : (locale === 'zh' ? '繼續付款' : 'Continue to Payment')}
            {!submitting && <ArrowRight size={18} />}
          </button>

          {!refundReady && (
            <p className="text-xs text-rose-400 text-center -mt-3">
              {locale === 'zh' ? '請填妥所有退款資料' : 'Please complete all refund fields'}
            </p>
          )}
          {refundReady && !marketingReady && (
            <p className="text-xs text-rose-400 text-center -mt-3">
              {locale === 'zh' ? '請選擇一個市場推廣渠道' : 'Please select a marketing channel'}
            </p>
          )}
        </motion.div>
      </div>
    </div>
  );
}

function Row({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex items-center gap-2 text-sm text-ink-soft">
        {icon}
        {label}
      </span>
      <span className="font-medium text-ink text-sm text-right">{value}</span>
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <label className="block text-xs text-ink-soft mb-1">{label}</label>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full px-4 py-2.5 rounded-lg border border-charcoal/15 bg-white/60 text-sm focus:outline-none focus:border-accent"
      />
    </div>
  );
}
