'use client';
import { useBookingRules } from '@/lib/bookingRulesClient';

import { useEffect, useMemo, useState } from 'react';
import { useLocale } from 'next-intl';
import { Link } from '@/i18n/routing';
import { useAuth } from '@/contexts/AuthContext';
import { venues as staticVenues, getVenueBySlug } from '@/lib/venues';
import { loadAllVenues, venuesSnapshot } from '@/lib/venueRegistry';
import type { Venue, PeakDayConfig } from '@/types';
import { CUSTOM_ITEM_CATEGORIES, guessCustomItemCategory, type CustomItemCategory } from '@/lib/customItemCategory';
import { getPeakDay } from '@/lib/peakDays';
import { resolvePeakRule } from '@/lib/peakDayRules';
import {
  allAddOns,
  calculatePricing,
  adultEquivalent,
  calculateDeposit,
  calculateSecurityDeposit,
  SHISHA_MAX_PIPES,
  getShishaFlavorLabel,
  venueDrinksIncluded,
  calcShishaPrice, stampAddOnPrices, shishaPrices, shishaFlavors,
  PARTIAL_PAX_ADDON_IDS,
} from '@/lib/pricing';
import { useAddOnConfig } from '@/lib/addOnConfigClient';
import type { DirectBookingClash } from '@/lib/directBookingClashes';
import { activePackages, getPackageBySlug, CATEGORY_LABEL } from '@/lib/packages';
import { usePackages } from '@/lib/packageRegistryClient';
import { createBookingDraft, buildClaimUrl } from '@/lib/bookingDrafts';
import { adminDiscountAmount } from '@/lib/bookingMoney';
import CateringPickerModal, { type CateringSelection } from '@/components/booking/CateringPickerModal';
import HotpotSoupPicker from '@/components/booking/HotpotSoupPicker';
import { applyHotpotSoups, hotpotPackageEntry, hotpotSoupSlots } from '@/lib/hotpot';
import { calcCateringTotal } from '@/lib/pricing';
import { getHoliday } from '@/lib/hkHolidays';
import { normalizeHkPhone, isValidHkPhone, formatHkPhone } from '@/lib/whatsapp';
import { adminApiFetch } from '@/lib/adminApiFetch';
import { getChannelRegistry, staffChannelOptions, type MarketingChannelOption } from '@/lib/marketingChannels';
import {
  Calendar, Clock, Users, Plus, Minus, Link as LinkIcon, Copy, Check, ArrowLeft, MessageCircle,
  Loader2, AlertCircle, Tag, Package as PackageIcon, X as XIcon, Calculator,
} from 'lucide-react';

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
}
function toHHMM(min: number): string {
  // Wrap around 24h so overnight bookings (e.g. 22:00 + 5h) produce "03:00"
  // rather than "27:00". Day rollover is tracked separately via endDate.
  const wrapped = ((min % (24 * 60)) + 24 * 60) % (24 * 60);
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function addDays(yyyyMmDd: string, n: number): string {
  // Reassemble from local components — toISOString() goes to UTC and would
  // land on the previous day for HKT (UTC+8) users.
  const d = new Date(`${yyyyMmDd}T00:00:00`);
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export default function AdminNewBookingPage() {
  // Registry-backed venue list (分店管理) — static array is the
  // first paint; Firestore overrides so new/edited venues appear.
  const [venues, setVenues] = useState<Venue[]>(staticVenues);
  useEffect(() => { loadAllVenues().then(setVenues).catch(() => {}); }, []);
  const locale = useLocale() as 'zh' | 'en';
  const { user, hasPermission } = useAuth();

  // ── Booking content ───────────────────────────
  const [venueId, setVenueId] = useState<string>('cwb');
  const [date, setDate] = useState<string>('');
  // 特別日子 (peak day) — surcharge auto-included; minimums advisory.
  const [peakCfg, setPeakCfg] = useState<PeakDayConfig | null>(null);
  useEffect(() => {
    if (!date) { setPeakCfg(null); return; }
    let stale = false;
    getPeakDay(date).then((c) => { if (!stale) setPeakCfg(c); });
    return () => { stale = true; };
  }, [date]);
  const [startTime, setStartTime] = useState<string>('14:00');
  const [hours, setHours] = useState<number>(4);
  const [adultCount, setAdultCount] = useState<number>(15);
  const [childCount, setChildCount] = useState<number>(0);
  const guestCount = adultCount + childCount;
  const adultEquiv = adultCount + 0.5 * childCount;
  const [addOnQty, setAddOnQty] = useState<Record<string, number>>({});
  // BBQ / hotpot packages for only PART of the group (Heidi 2026-12-03):
  // a WhatsApp deal may be 20 pax of venue but BBQ for 12. The head
  // count typed per add-on id, '' = everyone — stored as `options.pax`
  // on the entry, exactly as the booking-edit page does, so pricing,
  // receipts and the cleaner's note all read the same number. The
  // customer site never offers this: there BBQ follows the head count.
  const [addOnPax, setAddOnPax] = useState<Record<string, string>>({});
  const partialPaxOf = (id: string): number => {
    const n = Number(addOnPax[id]);
    return (PARTIAL_PAX_ADDON_IDS as readonly string[]).includes(id) && Number.isFinite(n) && n > 0 ? n : 0;
  };
  // Admin-defined custom add-ons (name + price). Same shape as on the
  // booking-edit page; entries get a `custom-<timestamp>` id and the
  // customName + customPrice live on options. Customers never see
  // these — staff use them for ad-hoc charges like 「4位代燒員」.
  const [customAddOns, setCustomAddOns] = useState<Array<{ id: string; name: string; price: number; category: CustomItemCategory }>>([]);
  const [hasBYOFood, setHasBYOFood] = useState<boolean>(false);
  // Optional admin override for security deposit — when CS evaluates a
  // customer as higher-risk and wants to lift the deposit above the
  // tiered formula. Empty string = use auto-tier; non-empty number
  // overrides. Heidi 2026-06-22.
  const [securityDepositOverrideInput, setSecurityDepositOverrideInput] = useState<string>('');

  // Catering picker state — modal-driven; selection becomes the
  // catering add-on's options blob at submit time.
  const [cateringModalOpen, setCateringModalOpen] = useState(false);
  const [cateringSelection, setCateringSelection] = useState<CateringSelection | null>(null);

  // Shisha-specific options — flavors are picked per head; pipes are
  // capped by SHISHA_MAX_PIPES (currently 2). Admin can leave this
  // empty when issuing the link; the customer / admin can fill in
  // flavors later from /admin/bookings/[id] without invalidating the
  // booking.
  const [shishaOptions, setShishaOptions] = useState<{
    pipes: number;
    flavors: string[];
    staffSetup: boolean;
    staffSetupTime?: string;
  }>({ pipes: 1, flavors: [], staffSetup: false });
  // 火鍋湯底 picks (soup ids, one per pot — lib/hotpot.ts). Optional for
  // staff: a link can go out before the customer decides, and the soup
  // gets filled in later on /admin/bookings/[id].
  const [hotpotSoups, setHotpotSoups] = useState<string[]>([]);

  // ── Package selector ───────────────────────────
  // null = à-la-carte (default). When set to a slug, venue + hours lock
  // to the package and the pricing card replaces the per-hour subtotal
  // with the fixed package fee.
  const [packageSlug, setPackageSlug] = useState<string | null>(null);
  // Airbnb 單 (Heidi 2026-09-28): internal-only direct bookings from the
  // Airbnb platform — flat admin-entered totals (rent + extras), NO
  // security deposit, channel auto-tagged 'airbnb'.
  const [isAirbnb, setIsAirbnb] = useState(false);
  const [airbnbRent, setAirbnbRent] = useState('');
  const [airbnbExtras, setAirbnbExtras] = useState('');
  // 商業租場使用 (Heidi 2026-11-13): a commercial hire quoted by CS — NOT a
  // package and never offered on the public site. Any venue; staff type
  // the rent and the 按金 themselves, the head count is optional (it does
  // not drive the rent) and add-ons work as usual. Stored as
  // `isCommercial` so later edits keep the typed rent instead of
  // re-deriving it from the per-head formula.
  const [isCommercial, setIsCommercial] = useState(false);
  // 附加服務管理 settings — activates staff-set add-on prices; the
  // component re-renders once they are loaded.
  useAddOnConfig();
  const { version: pkgVersion } = usePackages(); // 套餐管理
  useBookingRules(); // 預訂規則: deposit tiers, instalment
  const [commercialRent, setCommercialRent] = useState('');
  const [commercialDeposit, setCommercialDeposit] = useState('');
  const commercialRentNum = Math.max(0, parseFloat(commercialRent) || 0);
  const commercialDepositNum = Math.max(0, parseFloat(commercialDeposit) || 0);

  // ── Promo code (validated via /api/promo/validate) ────────────────
  const [promoInput, setPromoInput] = useState('');
  const [promoChecking, setPromoChecking] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promo, setPromo] = useState<{
    codeId: string;
    code: string;
    type: 'percent' | 'cash' | 'free_drinks' | 'per_pax';
    amount: number;
    freeDrinks: boolean;
  } | null>(null);

  // ── Customer info ───────────────────────────
  // 折扣優惠 — private deal typed by staff (Heidi 2026-10-31). Three
  // ways to express it, all stored in BookingRecord.adminDiscount shape:
  //   cash     → 現金扣減 HK$X            (type cash,    scope all)
  //   rent_pct → 場租折扣 X%（加購照原價）  (type percent, scope rent)
  //   all_pct  → 全單折扣 X%              (type percent, scope all)
  const [discMode, setDiscMode] = useState<'none' | 'cash' | 'rent_pct' | 'all_pct'>('none');
  const [discValue, setDiscValue] = useState('');
  const [discNote, setDiscNote] = useState('');
  const [customerName, setCustomerName] = useState('');
  // ── Direct (offline) booking mode — Finance Phase 1 ──
  // 'link' = the classic pay-link draft; 'direct' = record a booking that
  // already happened offline (broker / walk-in / WhatsApp FPS): creates a
  // confirmed booking immediately with the received payments logged.
  const [mode, setMode] = useState<'link' | 'direct'>('link');
  const [channelOptions, setChannelOptions] = useState<MarketingChannelOption[]>([]);
  const [directChannel, setDirectChannel] = useState('agent');
  const [directChannelCustom, setDirectChannelCustom] = useState('');
  const [directPayments, setDirectPayments] = useState<{ date: string; method: 'fps' | 'cash' | 'kpay' | 'other'; amount: string }[]>(
    [{ date: new Date().toISOString().slice(0, 10), method: 'fps', amount: '' }],
  );
  const [directResult, setDirectResult] = useState<{ bookingId: string; balanceDue: number; paid: number; overlaps?: DirectBookingClash[] } | null>(null);
  /** One clash in words, e.g. 「Google 日曆「行家 Amy」 2026-11-20 19:00–23:00」. */
  const clashText = (c: DirectBookingClash): string => {
    const when = `${c.date} ${c.startTime}–${c.endTime}`;
    if (c.kind === 'calendar') return locale === 'zh' ? `Google 日曆「${c.label}」 ${when}` : `Google Calendar "${c.label}" ${when}`;
    if (c.kind === 'block') return locale === 'zh' ? `人手封鎖 ${when}` : `Manual block ${when}`;
    return `${c.label}${c.bookingId ? ` #${c.bookingId.slice(0, 8)}` : ''} ${when}`;
  };
  useEffect(() => {
    // The channel registry (內容管理 → 來源渠道): broker / platform channels
    // first (commission rules key on their ids), then the rest.
    getChannelRegistry().then((registry) => setChannelOptions(staffChannelOptions(registry))).catch(() => {});
  }, []);
  const [customerWhatsapp, setCustomerWhatsapp] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [notes, setNotes] = useState('');

  // ── Submit state ───────────────────────────
  const [submitting, setSubmitting] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Default the date to tomorrow on mount (avoids past-date submission)
  useEffect(() => {
    if (!date) {
      const t = new Date();
      t.setDate(t.getDate() + 1);
      setDate(t.toISOString().split('T')[0]);
    }
  }, [date]);


  const venue = venues.find((v) => v.id === venueId);
  // Match the customer-side rule (book/[branchSlug]/page.tsx) EXACTLY:
  // Fri / Sat / public holiday / eve-of-public-holiday → weekend rate
  // ($58/pax/hr). Sun + Mon–Thu remain weekday ($50). The eve check
  // assembles next day from LOCAL date components (not toISOString,
  // which can roll back to UTC and miss the holiday by one day) — so
  // e.g. 2026-06-30 correctly resolves to 2026-07-01 (HKSAR Day,
  // public holiday) and lands on the weekend tier.
  const calendarWeekend = useMemo(() => {
    if (!date) return false;
    const day = new Date(`${date}T00:00:00`).getDay();
    if (day === 5 || day === 6) return true;
    if (getHoliday(date)?.type === 'public') return true;
    const next = new Date(`${date}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    if (getHoliday(nextStr)?.type === 'public') return true;
    return false;
  }, [date]);

  // Human-readable reason for the peak chip (PH name / "eve of PH" /
  // Fri-Sat). Mirrors the customer-side `peakReason` so the admin
  // sees the same justification that gets surfaced to the customer.
  const peakReason = useMemo<
    null | { kind: 'friday' | 'saturday' | 'holiday' | 'holiday-eve'; holidayName?: string }
  >(() => {
    if (!date) return null;
    const day = new Date(`${date}T00:00:00`).getDay();
    if (day === 5) return { kind: 'friday' };
    if (day === 6) return { kind: 'saturday' };
    const todayH = getHoliday(date);
    if (todayH?.type === 'public') return { kind: 'holiday', holidayName: todayH.name[locale] };
    const next = new Date(`${date}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    const nextH = getHoliday(nextStr);
    if (nextH?.type === 'public') return { kind: 'holiday-eve', holidayName: nextH.name[locale] };
    return null;
  }, [date, locale]);

  // Sync shisha flavor array length with the chosen head count so
  // adding/removing a head doesn't leave a dangling entry.
  const shishaHeads = addOnQty['shisha'] || 0;
  useEffect(() => {
    if (shishaHeads === 0) return;
    setShishaOptions((prev) => {
      const flavors = Array.from({ length: shishaHeads }, (_, i) => prev.flavors[i] || '');
      const pipes = Math.min(SHISHA_MAX_PIPES, Math.max(1, Math.min(prev.pipes, shishaHeads)));
      return { ...prev, pipes, flavors };
    });
  }, [shishaHeads]);

  // Pricing — for the shisha add-on we attach the per-head flavor /
  // pipe / staff-setup options so calculatePricing applies the right
  // tier and the resulting BookingRecord can render full breakdowns
  // later. Flavor strings can be empty (admin postpones the pick);
  // empty entries are dropped from the saved options array so the
  // booking detail page can show a clean "awaiting flavors" hint.
  const selectedAddOnList = applyHotpotSoups([
    ...Object.entries(addOnQty)
      .filter(([, q]) => q > 0)
      .map(([id, quantity]) => {
        if (id === 'shisha') {
          const flavors = (shishaOptions.flavors || []).filter((f) => !!f);
          return {
            id,
            quantity,
            options: {
              pipes: shishaOptions.pipes,
              flavors,
              staffSetup: shishaOptions.staffSetup,
              ...(shishaOptions.staffSetup && shishaOptions.staffSetupTime
                ? { staffSetupTime: shishaOptions.staffSetupTime }
                : {}),
            },
          };
        }
        if (id === 'catering' && cateringSelection) {
          return { id, quantity: 1, options: cateringSelection };
        }
        const pax = partialPaxOf(id);
        return pax > 0 ? { id, quantity, options: { pax } } : { id, quantity };
      }),
    ...customAddOns
      .filter((c) => c.name.trim() !== '' && c.price >= 0)
      .map((c) => ({
        id: c.id,
        quantity: 1,
        options: { customName: c.name.trim(), customPrice: Math.max(0, Math.floor(c.price)), customCategory: c.category },
      })),
  ], hotpotSoups, adultEquiv);
  // Pots to pick soups for (0 = no hotpot package ticked), and which
  // package row carries the picker. The 15 line is the CHARGED headcount
  // (adultEquiv — a child counts ½).
  const hotpotSlots = hotpotSoupSlots(adultEquiv, selectedAddOnList);
  const hotpotPickerRowId = hotpotPackageEntry(selectedAddOnList)?.id;

  // Resolve the picked package (if any) so the venue + hours lock-ins
  // and the override pricing logic share a single source of truth.
  const selectedPackage = useMemo(
    () => (packageSlug ? getPackageBySlug(packageSlug) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [packageSlug, pkgVersion],
  );

  // When a package is picked, force the booking to its locked venue + duration.
  useEffect(() => {
    if (!selectedPackage) return;
    if (venueId !== selectedPackage.venueId) setVenueId(selectedPackage.venueId);
    if (hours !== selectedPackage.durationHours) setHours(selectedPackage.durationHours);
  }, [selectedPackage, venueId, hours]);

  const peakRule = venue ? resolvePeakRule(peakCfg, venue.id) : null;
  // CS may adjust the surcharge PER HEAD before sending the link / saving
  // (Heidi 2026-11-30: the rule says $50/位 but WhatsApp agreed $20, or 0
  // = waived). '' = follow the rule (default). Stored per head so a later
  // headcount change re-derives the total at the agreed rate.
  const [peakPerHeadStr, setPeakPerHeadStr] = useState('');
  useEffect(() => { setPeakPerHeadStr(''); }, [date, venueId]);
  const peakPerHead = peakPerHeadStr.trim() !== '' && Number.isFinite(Number(peakPerHeadStr))
    ? Math.max(0, Number(peakPerHeadStr))
    : null;
  const peakOverride = peakPerHead !== null ? { perHead: peakPerHead } : null;
  // 特別日子剔咗「假日價」→ 平日照計週末 tier。
  const isWeekend = calendarWeekend || peakRule?.forceWeekendRate === true;
  const pricing = venue
    ? calculatePricing(venue, isWeekend, hours, guestCount, selectedAddOnList, childCount, peakRule?.surchargePerHead || 0, peakOverride,
        isCommercial ? commercialRentNum : undefined, date)
    : null;

  // Mirror the customer-facing pricing flow exactly so admin-issued
  // links match what the customer sees on the confirm page.
  //   subtotal       = rental + add-ons (+ package fee + extra-pax)
  //   securityDeposit = tiered ($1k/2k/4k) — package overrides with its
  //                    own deposit field (e.g. corporate-tst = $2k)
  //   grandTotal     = subtotal + securityDeposit
  //   deposit        = full grandTotal if ≤ $10k, else 50% (upfront pay-now)
  // Headcount-free package (flat price, 不限人頭 — e.g. CWB birthday):
  // the 人數 card is hidden and counts are pinned so a well-meaning staff
  // number can't pollute per-pax add-on math or reports (Heidi 2026-09).
  const isHeadcountFreePackage = !!selectedPackage && selectedPackage.extraPaxPrice == null;
  useEffect(() => {
    if (isHeadcountFreePackage) {
      // Same values the customer package page stores (basePax || 1, no
      // children) — keeps drafts/bookings consistent across surfaces.
      setAdultCount(selectedPackage?.basePax || 1);
      setChildCount(0);
    }
  }, [isHeadcountFreePackage, selectedPackage]);
  const extraPaxCharge = (selectedPackage?.basePax != null && selectedPackage?.extraPaxPrice != null)
    ? Math.max(0, guestCount - selectedPackage.basePax) * selectedPackage.extraPaxPrice
    : 0;
  const airbnbRentNum = Math.max(0, parseFloat(airbnbRent) || 0);
  const airbnbExtrasNum = Math.max(0, parseFloat(airbnbExtras) || 0);
  const airbnbSubtotal = airbnbRentNum + airbnbExtrasNum;
  const subtotalAfterPackage = isAirbnb
    ? airbnbSubtotal
    : pricing
      ? (isCommercial
          ? commercialRentNum + pricing.addOnTotal
          : selectedPackage
            ? selectedPackage.price + extraPaxCharge + pricing.addOnTotal
            : pricing.subtotal)
      : 0;
  const adminDiscount = (() => {
    const raw = Math.max(0, parseFloat(discValue) || 0);
    if (discMode === 'none' || raw <= 0) return null;
    const type = discMode === 'cash' ? 'cash' as const : 'percent' as const;
    return {
      type,
      value: type === 'percent' ? Math.min(100, raw) : Math.round(raw),
      scope: discMode === 'rent_pct' ? 'rent' as const : 'all' as const,
      ...(discNote.trim() ? { note: discNote.trim().slice(0, 200) } : {}),
    };
  })();
  // Rent / add-on split the discount is measured against — the same
  // baseCharge / addOnTotal the draft stores, so adminDiscountAmount()
  // here equals what the claim page, create route and receipts compute.
  const discountBaseCharge = isAirbnb
    ? airbnbRentNum
    : isCommercial ? commercialRentNum
    : selectedPackage ? selectedPackage.price + extraPaxCharge : (pricing?.baseCharge || 0);
  const discountAddOnTotal = isAirbnb ? airbnbExtrasNum : (pricing?.addOnTotal || 0);
  const adminDiscountHkd = adminDiscountAmount({
    pricing: { baseCharge: discountBaseCharge, addOnTotal: discountAddOnTotal, subtotal: subtotalAfterPackage },
    adminDiscount,
  });
  const effectiveSubtotal = Math.max(0, subtotalAfterPackage - (promo?.amount || 0) - adminDiscountHkd);
  // Deposit tier is keyed off the PRE-promo rental cost (subtotalAfterPackage),
  // not the post-promo effective subtotal. Otherwise a $250 promo on a $4,250
  // booking drops the effective subtotal to exactly $4,000, which falls back
  // into the lower $1k tier per the "> 4000" threshold — even though the
  // actual venue/add-on cost still warrants the $2k tier. The promo is a
  // discount on what the customer PAYS, not on the rental risk we hold.
  // Security deposit resolution order:
  //   1. Admin override (typed in the input below) — wins when
  //      Heidi/CS bumps the deposit for a higher-risk customer.
  //   2. Package's fixed deposit (e.g. corporate-tst = \$2k).
  //   3. Auto-tier formula keyed off pre-promo subtotal.
  const securityDepositOverrideNum = (() => {
    const t = securityDepositOverrideInput.trim();
    if (t === '') return null;
    const n = parseInt(t, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  })();
  // A previously validated code must be reapplied after changing the booking.
  useEffect(() => { setPromo(null); setPromoError(null); }, [date, venueId, selectedPackage?.slug, subtotalAfterPackage, guestCount]);

  const securityDepositAuto = selectedPackage?.deposit ?? calculateSecurityDeposit(subtotalAfterPackage);
  // Airbnb bookings carry NO security deposit — the platform handles
  // damage claims; extra charges are chased via 按金結算's overflow path.
  // Commercial hire: the 按金 is whatever staff typed, nothing derived.
  const securityDeposit = isAirbnb ? 0 : isCommercial ? commercialDepositNum : (securityDepositOverrideNum ?? securityDepositAuto);
  const grandTotal = effectiveSubtotal + securityDeposit;
  const deposit = isAirbnb ? grandTotal : calculateDeposit(grandTotal, date || undefined);
  const balanceDue = Math.max(0, grandTotal - deposit);

  const endTime = useMemo(() => {
    if (!startTime) return '';
    return toHHMM(toMinutes(startTime) + hours * 60);
  }, [startTime, hours]);

  // Day rollover when (start + hours) crosses midnight. Tracked separately
  // from endTime so the backend can split blocked_slots correctly.
  const endDate = useMemo(() => {
    if (!startTime || !date) return undefined;
    const totalMin = toMinutes(startTime) + hours * 60;
    const dayOffset = Math.floor(totalMin / (24 * 60));
    return dayOffset > 0 ? addDays(date, dayOffset) : undefined;
  }, [startTime, hours, date]);

  const branchSlug = useMemo(() => {
    return venue?.slug || '';
  }, [venue]);

  // Validation
  const whatsappValid = !customerWhatsapp || isValidHkPhone(customerWhatsapp);
  const canSubmit = !!user && !!date && !!startTime && hours > 0 && (isCommercial ? commercialRentNum > 0 : guestCount > 0) && !!venue && !!pricing && whatsappValid && !submitting && (!isAirbnb || airbnbSubtotal > 0);

  async function handleApplyPromo() {
    const code = promoInput.trim().toUpperCase();
    if (!code) return;
    setPromoChecking(true);
    setPromoError(null);
    try {
      // For free-drinks promos we tell the server to project the drinks cost
      // even if the cart doesn't include drinks — admin can pre-apply the
      // benefit and the customer claim flow will add drinks automatically.
      const drinksInCart = selectedAddOnList.some((a) => a.id === 'drinks');
      const projectedDrinksCost = drinksInCart ? 0 : Math.round(25 * adultEquiv);
      const res = await fetch('/api/promo/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          subtotal: subtotalAfterPackage,
          // rent-scope % codes discount the rental portion only
          baseCharge: selectedPackage ? selectedPackage.price + extraPaxCharge : (pricing?.baseCharge ?? 0),
          adultEquiv: adultEquiv || 1,
          drinksCost: drinksInCart ? Math.round(25 * adultEquiv) : projectedDrinksCost,
          venueId,
          date, endDate, packageSlug: selectedPackage?.slug,
          // No userId here — admin is creating, not the customer.
        }),
      });
      const data = await res.json();
      if (!data.valid) {
        setPromo(null);
        setPromoError(
          data.reason === 'not_found'   ? (locale === 'zh' ? '優惠碼不存在' : 'Code not found')
          : data.reason === 'disabled'  ? (locale === 'zh' ? '優惠碼已暫停' : 'Code disabled')
          : data.reason === 'expired'   ? (locale === 'zh' ? '優惠碼已過期' : 'Code expired')
          : data.reason === 'not_started' ? (locale === 'zh' ? `優惠由 ${data.startDate} 開始` : `Starts ${data.startDate}`)
          : data.reason === 'excluded_date' ? (locale === 'zh' ? '此優惠碼不適用於所選活動日期' : 'Excluded event date')
          : data.reason === 'wrong_package' ? (locale === 'zh' ? '此優惠碼不適用於所選套餐／訂場類型' : 'Ineligible package or booking type')
          : data.reason === 'missing_booking_context' ? (locale === 'zh' ? '請先確認活動日期' : 'Confirm event dates first')
          : data.reason === 'wrong_venue' ? (locale === 'zh' ? '此優惠碼唔適用於依間分店' : 'Code not valid at this branch')
          : data.reason === 'sold_out'  ? (locale === 'zh' ? '優惠碼已用完' : 'Code sold out')
          : data.reason === 'min_subtotal' ? (locale === 'zh' ? `需滿 HK$${data.minSubtotal}` : `Min subtotal HK$${data.minSubtotal}`)
          : (locale === 'zh' ? `優惠碼無效（${data.reason || 'unknown'}）` : `Invalid code (${data.reason || 'unknown'})`)
        );
        return;
      }
      setPromo({
        codeId: data.codeId,
        code: data.code,
        type: data.type,
        amount: data.amount,
        freeDrinks: data.freeDrinks,
      });
      // free_drinks promo → auto-tick the drinks add-on so the saved
      // draft includes it. Mirrors the customer confirm page: when the
      // promo grants free drinks, the drinks add-on is added to the
      // cart at zero net cost (cost goes into pricing.addOnTotal, then
      // the promo's discount of equal value cancels it). Skipped for
      // venues that already bundle drinks (TST) — no add-on to add.
      if (data.freeDrinks
        && !drinksInCart
        && !venueDrinksIncluded(venue, venueId)
      ) {
        setAddOnQty((prev) => ({ ...prev, drinks: 1 }));
      }
    } catch (err) {
      setPromoError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setPromoChecking(false);
    }
  }

  /** Finance Phase 1 — record an OFFLINE booking directly (broker /
   *  walk-in / WhatsApp FPS). Same pricing payload as the draft link,
   *  plus channel + received payments; server creates it as confirmed
   *  with the money already logged. */
  const handleDirectSubmit = () => submitDirect(false);
  /** `allowOverlap`: staff have seen what the order clashes with and
   *  chose to add it anyway. */
  const submitDirect = async (allowOverlap: boolean) => {
    if (!canSubmit || !user || !venue || !pricing) return;
    if (!customerName.trim()) {
      alert(locale === 'zh' ? '直接落單必須填客人姓名' : 'Customer name is required for direct bookings');
      return;
    }
    const cleanPays = directPayments
      .map((r) => ({ date: r.date, method: r.method, amount: parseFloat(r.amount) || 0 }))
      .filter((r) => r.amount > 0 && r.date);
    const chosen = channelOptions.find((o) => o.id === directChannel);
    const isCustom = directChannel === '__custom__';
    if (isCustom && !directChannelCustom.trim()) {
      alert(locale === 'zh' ? '請填寫自訂渠道名稱' : 'Enter the custom channel name');
      return;
    }
    setSubmitting(true);
    try {
      const res = await adminApiFetch('/api/admin/booking-direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          venueId,
          branchSlug,
          date,
          startTime,
          endTime,
          ...(endDate ? { endDate } : {}),
          hours,
          guestCount,
          adultCount,
          childCount,
          isWeekend,
          addOns: isAirbnb ? [] : (packageSlug ? selectedAddOnList : stampAddOnPrices(selectedAddOnList, venue, null, date)),
          hasBYOFood,
          ...(peakPerHead !== null && !isAirbnb ? { peakSurchargePerHeadOverride: peakPerHead } : {}),
          pricing: isAirbnb
            ? {
                baseCharge: airbnbRentNum,
                addOnTotal: airbnbExtrasNum,
                subtotal: airbnbSubtotal,
                securityDeposit: 0,
                deposit: airbnbSubtotal,
              }
            : {
                baseCharge: isCommercial ? commercialRentNum : selectedPackage ? selectedPackage.price + extraPaxCharge : pricing.baseCharge,
                addOnTotal: pricing.addOnTotal,
                subtotal: subtotalAfterPackage,
                securityDeposit,
                deposit,
              },
          ...(isAirbnb ? { isAirbnb: true } : {}),
          ...(isCommercial ? { isCommercial: true } : {}),
          ...(packageSlug ? { packageSlug } : {}),
          customerName: customerName.trim(),
          ...(customerWhatsapp ? { whatsappPhone: normalizeHkPhone(customerWhatsapp) || customerWhatsapp } : {}),
          ...(customerEmail ? { customerEmail } : {}),
          ...(notes ? { notes } : {}),
          marketingChannel: isAirbnb ? 'airbnb' : (isCustom ? 'other' : directChannel),
          marketingChannelLabel: isAirbnb ? 'Airbnb' : (isCustom ? directChannelCustom.trim() : (chosen?.zh || directChannel)),
          payments: cleanPays,
          ...(adminDiscount ? { adminDiscount } : {}),
          ...(allowOverlap ? { allowOverlap: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        // Another booking / a site block is on that time. A Google
        // Calendar entry alone never gets here (see
        // lib/directBookingClashes). Staff decide — an offline order is
        // being RECORDED, it has already happened.
        const conflicts = ((data as { conflicts?: DirectBookingClash[] }).conflicts || []);
        const lines = conflicts.map((c) => `• ${clashText(c)}`).join('\n');
        const go = window.confirm(locale === 'zh'
          ? `呢個時段同以下項目撞咗：\n${lines || '（未能列出）'}\n\n仍然加入呢張線下訂單？（撳「確定」照樣加入，之後請自己處理撞期。）`
          : `This time overlaps:\n${lines || '(could not be listed)'}\n\nAdd the offline order anyway?`);
        if (go && !allowOverlap) { setSubmitting(false); await submitDirect(true); }
        return;
      }
      if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      setDirectResult(data as { bookingId: string; balanceDue: number; paid: number; overlaps?: DirectBookingClash[] });
    } catch (err) {
      alert((locale === 'zh' ? '建立失敗：' : 'Create failed: ') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (!canSubmit || !user || !venue || !pricing) return;
    setSubmitting(true);
    try {
      const id = await createBookingDraft({
        createdBy: user.uid,
        venueId,
        branchSlug,
        date,
        startTime,
        endTime,
        ...(endDate ? { endDate } : {}),
        hours,
        guestCount,
        adultCount,
        childCount,
        isWeekend,
        // Sold at today's prices — kept if prices change before the claim.
        addOns: packageSlug ? selectedAddOnList : stampAddOnPrices(selectedAddOnList, venue, null, date),
        hasBYOFood,
        ...(peakPerHead !== null ? { peakSurchargePerHeadOverride: peakPerHead } : {}),
        pricing: {
          // Packages: flat package portion, NOT the per-head artifact.
          // Commercial hire: the rent staff typed.
          baseCharge: isCommercial ? commercialRentNum : selectedPackage ? selectedPackage.price + extraPaxCharge : pricing.baseCharge,
          addOnTotal: pricing.addOnTotal,
          // PRE-promo subtotal (baseCharge + addOnTotal + package extras).
          // This is the convention every other flow uses: venue page
          // (customer self-booking), updateBookingDateTime, claim page,
          // confirm page all subtract `promoDiscount` from the stored
          // subtotal at display / deposit-calc time. Storing POST-promo
          // here (commit c2e617a) caused #QotleDvT to undercharge by the
          // promo amount: claim+confirm pages subtracted promo a SECOND
          // time, so pricing.deposit was computed as $7,550 instead of
          // $7,800 and Stripe charged $250 short. Display formatting for
          // 小計 happens in admin/bookings/[id] which now subtracts promo
          // at render time — same as the customer-facing breakdown.
          subtotal: subtotalAfterPackage,
          securityDeposit,
          deposit,
        },
        ...(customerName ? { customerName } : {}),
        ...(customerWhatsapp ? { customerWhatsapp: normalizeHkPhone(customerWhatsapp) || customerWhatsapp } : {}),
        ...(customerEmail ? { customerEmail } : {}),
        ...(notes ? { notes } : {}),
        ...(packageSlug ? { packageSlug } : {}),
        ...(isCommercial ? { isCommercial: true } : {}),
        ...(promo
          ? {
              promoCode: promo.code,
              promoCodeId: promo.codeId,
              promoDiscount: promo.amount,
              ...(promo.freeDrinks ? { promoFreeDrinksCost: promo.amount } : {}),
            }
          : {}),
        ...(adminDiscount ? { adminDiscount } : {}),
      });
      setDraftId(id);
    } catch (err) {
      alert((locale === 'zh' ? '建立預訂失敗：' : 'Failed to create draft: ') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSubmitting(false);
    }
  };

  const claimUrl = draftId ? buildClaimUrl(draftId, locale) : '';

  const handleCopy = async () => {
    if (!claimUrl) return;
    try {
      await navigator.clipboard.writeText(claimUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback
      window.prompt(locale === 'zh' ? '複製此連結' : 'Copy this link', claimUrl);
    }
  };

  const whatsappPrefilled = useMemo(() => {
    if (!claimUrl) return '';
    const customerLabel = customerName || (locale === 'zh' ? '你' : 'you');
    const message =
      locale === 'zh'
        ? `Hi ${customerLabel}！我哋幫你預備好咗 SPACO 嘅預訂，請撳呢條 link 確認同付款：\n${claimUrl}\n\n⚠️ 重要事項：\n• 連結於 8 小時後失效\n• 本店不設任何留位形式，一切以付款作確認，先到先得\n• 如所訂之日子時間已被其他客人預訂，連結會即時失效\n\n如有問題請隨時 WhatsApp 我哋。`
        : `Hi ${customerLabel}! We've prepared your SPACO booking. Please tap this link to confirm and pay:\n${claimUrl}\n\n⚠️ Important:\n• This link expires in 8 hours\n• We do not hold slots — first to pay confirms the booking\n• If someone else books this slot first, the link will be invalidated immediately\n\nLet us know if you have any questions.`;
    if (customerWhatsapp && isValidHkPhone(customerWhatsapp)) {
      const e164 = normalizeHkPhone(customerWhatsapp) || customerWhatsapp;
      const num = e164.replace(/^\+/, '');
      return `https://wa.me/${num}?text=${encodeURIComponent(message)}`;
    }
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }, [claimUrl, customerName, customerWhatsapp, locale]);

  // ───────────────────────────────────────
  // Success view (draft created)
  // ───────────────────────────────────────
  if (draftId) {
    // Permission gate
  if (!hasPermission('bookings')) {
    return (
      <div className="text-center py-20 text-ink-soft">
        {locale === 'zh' ? '無權限存取' : 'Access Denied'}
      </div>
    );
  }

  return (
      <div className="max-w-2xl">
        <div className="mb-6">
          <Link href="/admin/bookings" className="inline-flex items-center gap-2 text-sm text-ink-soft hover:text-pink">
            <ArrowLeft size={16} />
            {locale === 'zh' ? '返回預訂列表' : 'Back to bookings'}
          </Link>
        </div>

        <div className="glass-card p-7 md:p-8">
          <div className="w-14 h-14 rounded-2xl bg-gradient-pink flex items-center justify-center text-white shadow-glow mb-5">
            <Check size={26} />
          </div>
          <h1 className="text-2xl font-bold font-display text-ink mb-2">
            {locale === 'zh' ? '預訂連結已產生' : 'Booking link created'}
          </h1>
          <p className="text-ink-soft mb-3">
            {locale === 'zh'
              ? '將條 link 經 WhatsApp 發畀客人，佢撳完登入就可以確認 + 付款。'
              : 'Send this link to the customer via WhatsApp. They tap, log in, confirm, and pay.'}
          </p>
          <div className="mb-6 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
            <p className="font-bold">⚠️ {locale === 'zh' ? '客人會睇到以下警示：' : 'Customer will see this warning:'}</p>
            <p>• {locale === 'zh' ? '連結於 8 小時後失效' : 'Link expires in 8 hours'}</p>
            <p>• {locale === 'zh' ? '本店不設任何留位形式，一切以付款作確認，先到先得' : 'No slot reservation — first to pay confirms'}</p>
            <p>• {locale === 'zh' ? '如所訂之日子時間已被其他客人預訂，連結會即時失效' : 'Link invalidates immediately if the slot is booked by someone else'}</p>
          </div>

          <label className="text-xs uppercase tracking-wider font-bold text-ink-soft mb-2 block">
            {locale === 'zh' ? '客人專屬連結' : 'Customer link'}
          </label>
          <div className="flex flex-col sm:flex-row gap-2 mb-6">
            <input
              type="text"
              readOnly
              value={claimUrl}
              className="flex-1 px-3 py-2.5 rounded-xl border border-charcoal/15 text-sm font-mono bg-white/80 select-all"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button
              onClick={handleCopy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-accent text-white text-sm font-semibold hover:bg-accent/90"
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? (locale === 'zh' ? '已複製' : 'Copied') : (locale === 'zh' ? '複製' : 'Copy')}
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <a
              href={whatsappPrefilled}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-emerald-500 text-white font-semibold hover:bg-emerald-600 transition-colors"
            >
              <MessageCircle size={16} />
              {locale === 'zh' ? '經 WhatsApp 發送' : 'Send via WhatsApp'}
            </a>
            <button
              onClick={() => {
                setDraftId(null);
                setCopied(false);
              }}
              className="flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-white/80 border-2 border-charcoal/15 text-ink font-semibold hover:bg-white"
            >
              <Plus size={16} />
              {locale === 'zh' ? '建立另一個' : 'Create another'}
            </button>
          </div>

          {/* Summary recap */}
          <div className="mt-6 pt-5 border-t border-charcoal/10 text-sm text-ink-soft space-y-1">
            <p><strong className="text-ink">{venue?.name[locale]}</strong></p>
            <p>{date} · {startTime}–{endTime} ({hours}h) · {guestCount} {locale === 'zh' ? '人' : 'pax'}</p>
            {customerName && <p>{locale === 'zh' ? '客人：' : 'Customer: '}{customerName}{customerWhatsapp ? ` · ${formatHkPhone(customerWhatsapp)}` : ''}</p>}
            <p className="text-ink font-semibold pt-1">
              HK${effectiveSubtotal.toLocaleString()} + HK${securityDeposit.toLocaleString()} {locale === 'zh' ? '可退按金' : 'refundable deposit'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  // ───────────────────────────────────────
  // Form view
  // ───────────────────────────────────────
  if (directResult) {
    return (
      <div className="max-w-2xl">
        <div className="mb-6">
          <Link href="/admin/bookings" className="inline-flex items-center gap-2 text-sm text-ink-soft hover:text-pink">
            <ArrowLeft size={16} />
            {locale === 'zh' ? '返回預訂列表' : 'Back to bookings'}
          </Link>
        </div>
        <div className="glass-card p-7 md:p-8">
          <div className="w-14 h-14 rounded-2xl bg-gradient-pink flex items-center justify-center text-white shadow-glow mb-5">
            <Check size={26} />
          </div>
          <h1 className="text-xl font-bold mb-2">{locale === 'zh' ? '✓ 線下訂單已建立' : '✓ Offline booking recorded'}</h1>
          <p className="text-sm text-ink-soft mb-1">
            {locale === 'zh' ? '已收款' : 'Paid'}: HK${directResult.paid.toLocaleString()}
            {directResult.balanceDue > 0 && (
              <span className="text-amber-700 font-semibold">
                {' '}· {locale === 'zh' ? '尚欠' : 'Owed'} HK${directResult.balanceDue.toLocaleString()}
              </span>
            )}
          </p>
          <p className="text-xs text-ink-soft mb-5">
            {locale === 'zh'
              ? '訂單已確認並鎖起時段，會計入財務報表。Google Calendar 已同步。'
              : 'Confirmed, slot locked, counted in finance. Google Calendar synced.'}
          </p>
          {(directResult.overlaps?.length ?? 0) > 0 && (
            <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <p className="font-semibold mb-1">
                {locale === 'zh' ? '呢張單同以下項目時間重疊（已照樣加入）：' : 'This order overlaps (added anyway):'}
              </p>
              <ul className="space-y-0.5">
                {directResult.overlaps!.map((c, i) => <li key={i}>• {clashText(c)}</li>)}
              </ul>
              {directResult.overlaps!.some((c) => c.kind === 'calendar') && (
                <p className="mt-2">
                  {locale === 'zh'
                    ? '如果 Google 日曆嗰個行程其實就係呢張單，請喺 Google 日曆刪返佢 — 系統已經為呢張單開咗一個新行程，唔刪就會見到兩個。'
                    : 'If that Google Calendar entry is this same booking, delete it there — the system has created its own event for this order.'}
                </p>
              )}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <Link href={`/admin/bookings/${directResult.bookingId}`} className="btn-primary text-sm">
              {locale === 'zh' ? '打開訂單詳情' : 'Open booking'}
            </Link>
            <button
              onClick={() => { setDirectResult(null); }}
              className="px-4 py-2 rounded-xl border border-charcoal/15 bg-white text-sm font-medium hover:bg-cream"
            >
              {locale === 'zh' ? '再開一張' : 'Record another'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl">
      <div className="mb-6">
        <Link href="/admin/bookings" className="inline-flex items-center gap-2 text-sm text-ink-soft hover:text-pink">
          <ArrowLeft size={16} />
          {locale === 'zh' ? '返回預訂列表' : 'Back to bookings'}
        </Link>
      </div>

      <div className="mb-6">
        <span className="chip mb-3"><LinkIcon size={12} className="text-pink" /> {locale === 'zh' ? '替客人建立預訂' : 'Staff-initiated booking'}</span>
        <h1 className="text-heading font-display">
          <span className="text-ink">{locale === 'zh' ? '新增 ' : 'New '}</span>
          <span className="text-gradient-pink">{locale === 'zh' ? '預訂連結' : 'Booking Link'}</span>
        </h1>
        <p className="text-ink-soft mt-3 max-w-2xl">
          {locale === 'zh'
            ? '幫 WhatsApp 客人預先填好預訂內容，產生條獨立 link 畀佢確認 + 付款。客人撳 link 之後會自動綁定佢個會員 account。'
            : 'Pre-fill a booking for a WhatsApp customer. Generates a unique link they tap to confirm and pay — automatically bound to their member account.'}
        </p>
      </div>

      {/* Mode toggle — pay-link draft vs direct offline record */}
      <div className="mb-6 flex gap-2">
        {([['link', '🔗', locale === 'zh' ? '產生付款連結' : 'Payment link', locale === 'zh' ? '客人自己撳 link 付款' : 'Customer pays via link'],
           ['direct', '🧾', locale === 'zh' ? '直接落單（線下已收款）' : 'Direct (paid offline)', locale === 'zh' ? '行家 / Walk-in / FPS 已收' : 'Broker / walk-in / FPS received']] as const).map(([m, icon, title, sub]) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={`flex-1 text-left rounded-2xl border-2 p-4 transition ${
              mode === m ? 'border-pink bg-pink/5 ring-1 ring-pink' : 'border-charcoal/10 bg-white/60 hover:border-charcoal/25'
            }`}
          >
            <p className="font-bold text-sm">{icon} {title}</p>
            <p className="text-[11px] text-ink-soft mt-0.5">{sub}</p>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          {/* Package selector. À-la-carte default; picking a package locks
              the venue + duration and replaces the per-hour subtotal with
              the fixed package fee. */}
          <div className="glass-card p-6">
            <h3 className="text-base font-bold mb-3 text-ink flex items-center gap-2">
              <PackageIcon size={16} className="text-pink" />
              {locale === 'zh' ? '套餐（可選）' : 'Package (optional)'}
            </h3>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => { setPackageSlug(null); setIsAirbnb(false); setIsCommercial(false); }}
                className={`px-3 py-2 rounded-xl text-sm font-medium transition-all border-2 ${
                  !packageSlug && !isAirbnb && !isCommercial
                    ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                    : 'bg-white/85 text-ink border-charcoal/15 hover:border-pink/60'
                }`}
              >
                {locale === 'zh' ? '自訂預訂（à la carte）' : 'Custom (à la carte)'}
              </button>
              {mode === 'direct' && (
                <button
                  type="button"
                  onClick={() => { setIsAirbnb(true); setPackageSlug(null); setIsCommercial(false); }}
                  className={`px-3 py-2 rounded-xl text-sm font-medium transition-all border-2 ${
                    isAirbnb
                      ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                      : 'bg-white/85 text-ink border-charcoal/15 hover:border-pink/60'
                  }`}
                >
                  🏠 Airbnb {locale === 'zh' ? '訂單' : 'order'}
                </button>
              )}
              {/* Staff-only: not a package, never on the public site. */}
              <button
                type="button"
                onClick={() => {
                  setIsCommercial(true); setPackageSlug(null); setIsAirbnb(false);
                  // Head count is optional here — start blank, not at the default 15.
                  setAdultCount(0); setChildCount(0);
                }}
                className={`px-3 py-2 rounded-xl text-sm font-medium transition-all border-2 ${
                  isCommercial
                    ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                    : 'bg-white/85 text-ink border-charcoal/15 hover:border-pink/60'
                }`}
              >
                🏢 {locale === 'zh' ? '商業租場使用' : 'Commercial hire'}
              </button>
              {activePackages().map((p) => (
                <button
                  key={p.slug}
                  type="button"
                  onClick={() => { setPackageSlug(p.slug); setIsAirbnb(false); setIsCommercial(false); }}
                  className={`px-3 py-2 rounded-xl text-sm font-medium transition-all border-2 ${
                    packageSlug === p.slug
                      ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                      : 'bg-white/85 text-ink border-charcoal/15 hover:border-pink/60'
                  }`}
                >
                  {p.name[locale]}
                  <span className="ml-2 text-[10px] opacity-80">${p.price.toLocaleString()}</span>
                </button>
              ))}
            </div>
            {selectedPackage && (
              <p className="text-xs text-ink-soft mt-3">
                {locale === 'zh'
                  ? `已鎖定：${selectedPackage.name.zh}．${selectedPackage.durationHours} 小時．場地 ${venue?.name.zh}`
                  : `Locked: ${selectedPackage.name.en} · ${selectedPackage.durationHours}h · ${venue?.name.en}`}
              </p>
            )}
            {isCommercial && (
              <div className="mt-4 rounded-xl border-2 border-sky-200 bg-sky-50/60 p-4 space-y-3">
                <p className="text-sm font-bold text-ink">🏢 {locale === 'zh' ? '商業租場 — 場租同按金自行輸入' : 'Commercial hire — type the rent and deposit'}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '場租 (HK$)' : 'Rent (HK$)'}</label>
                    <input
                      type="number" min={0}
                      value={commercialRent}
                      onChange={(e) => setCommercialRent(e.target.value)}
                      placeholder="0"
                      className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white font-bold"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '按金 (HK$)' : 'Security deposit (HK$)'}</label>
                    <input
                      type="number" min={0}
                      value={commercialDeposit}
                      onChange={(e) => setCommercialDeposit(e.target.value)}
                      placeholder="0"
                      className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white font-bold"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-ink-soft">
                  {locale === 'zh'
                    ? '任何分店都用得。場租唔按人頭計，人數可以唔填；附加服務照常加（按人頭嘅項目要填人數先計到）。呢個選項只喺後台有，客人喺網站揀唔到。'
                    : 'Any venue. Rent is not per head, so the head count is optional; add-ons work as usual (per-head items need a head count). Staff-only — never offered on the public site.'}
                </p>
              </div>
            )}
            {isAirbnb && (
              <div className="mt-4 rounded-xl border-2 border-rose-200 bg-rose-50/50 p-4 space-y-3">
                <p className="text-sm font-bold text-ink">🏠 {locale === 'zh' ? 'Airbnb 訂單金額（自行輸入，唔按人頭計）' : 'Airbnb amounts (flat, not per-head)'}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '長租總額 (HK$)' : 'Rental total (HK$)'}</label>
                    <input
                      type="number" min={0}
                      value={airbnbRent}
                      onChange={(e) => setAirbnbRent(e.target.value)}
                      placeholder="0"
                      className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white font-bold"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '額外附加費總額 (HK$，可選)' : 'Extras total (HK$, optional)'}</label>
                    <input
                      type="number" min={0}
                      value={airbnbExtras}
                      onChange={(e) => setAirbnbExtras(e.target.value)}
                      placeholder="0"
                      className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-ink-soft">
                  {locale === 'zh'
                    ? '呢類單冇按金。如有超時/損毀/罰款，活動後喺訂單頁「按金結算」照樣入扣減項目，系統會變成向客人追收嘅額外費用。渠道會自動標記為 Airbnb。'
                    : 'No security deposit. Post-event charges entered in Deposit Settlement become amounts to chase. Channel auto-tagged Airbnb.'}
                </p>
              </div>
            )}
          </div>

          {/* Venue */}
          <div className="glass-card p-6">
            <h3 className="text-base font-bold mb-4 text-ink">
              {locale === 'zh' ? '揀場地' : 'Venue'}
              {selectedPackage && (
                <span className="ml-2 text-xs font-normal text-ink-soft">
                  {locale === 'zh' ? '（套餐已鎖定）' : '(locked by package)'}
                </span>
              )}
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              {venues.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  disabled={!!selectedPackage}
                  onClick={() => setVenueId(v.id)}
                  className={`px-3 py-2.5 rounded-xl text-sm font-semibold transition-all border-2 ${
                    venueId === v.id
                      ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                      : 'bg-white/85 text-ink border-charcoal/15 hover:border-pink/60'
                  } disabled:opacity-40 disabled:cursor-not-allowed`}
                >
                  {v.name[locale]}
                </button>
              ))}
            </div>
          </div>

          {/* Date / time */}
          <div className="glass-card p-6 space-y-4">
            <h3 className="text-base font-bold text-ink flex items-center gap-2">
              <Calendar size={16} className="text-pink" />
              {locale === 'zh' ? '日期 + 時間' : 'Date + time'}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '日期' : 'Date'}</label>
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                />
              </div>
              <div>
                <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '開始時間' : 'Start time'}</label>
                <input
                  type="time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  step={1800}
                  className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                />
              </div>
              <div>
                <label className="text-xs text-ink-soft mb-1 block">{locale === 'zh' ? '時數' : 'Hours'}</label>
                <div className="flex items-center gap-1">
                  {/* Half-hour steps — customers book e.g. 12.5h (Heidi 2026-09). */}
                  <button type="button" onClick={() => setHours(Math.max(1, Math.round((hours - 0.5) * 2) / 2))} className="p-2 rounded-lg bg-white/85 border-2 border-charcoal/15"><Minus size={14} /></button>
                  <input
                    type="number"
                    min={1}
                    max={16}
                    step={0.5}
                    value={hours}
                    onChange={(e) => {
                      const raw = parseFloat(e.target.value);
                      setHours(Number.isFinite(raw) ? Math.max(1, Math.round(raw * 2) / 2) : 1);
                    }}
                    className="w-full px-2 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 text-center"
                  />
                  <button type="button" onClick={() => setHours(Math.min(16, Math.round((hours + 0.5) * 2) / 2))} className="p-2 rounded-lg bg-white/85 border-2 border-charcoal/15"><Plus size={14} /></button>
                </div>
              </div>
            </div>
            {endTime && (
              <p className="text-xs text-ink-soft">
                {locale === 'zh' ? '時段：' : 'Session: '}<span className="font-bold text-ink">{startTime}–{endTime}{endDate ? (locale === 'zh' ? `（翌日 ${endDate}）` : ` (next day ${endDate})`) : ''}</span>
                {isWeekend && <span className="ml-2 chip text-[10px]">{locale === 'zh' ? '週末/假日價 $58/位/h' : 'Weekend rate $58/pax/h'}</span>}
              </p>
            )}
            {peakRule && (
              <div className="rounded-xl border-2 border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 space-y-1.5">
                <div>
                  🎉 <b>{peakCfg?.note || (locale === 'zh' ? '特別日子' : 'Special day')}</b>
                  {peakRule.surchargePerHead
                    ? (locale === 'zh' ? ` — 每位 +$${peakRule.surchargePerHead} 附加費（已自動計入價錢）` : ` — +$${peakRule.surchargePerHead}/head surcharge (auto-included)`)
                    : ''}
                  {(peakRule.minHeadcount || peakRule.minHours)
                    ? (locale === 'zh'
                      ? `｜要求：${peakRule.minHeadcount ? `最少 ${peakRule.minHeadcount} 人` : ''}${peakRule.minHeadcount && peakRule.minHours ? '、' : ''}${peakRule.minHours ? `最少 ${peakRule.minHours} 小時` : ''}`
                      : ` | min ${peakRule.minHeadcount || '-'} guests / ${peakRule.minHours || '-'} hrs`)
                    : ''}
                </div>
                {(peakRule.surchargePerHead || 0) > 0 && (() => {
                  // Per-head rate CS is charging (rule default unless typed) and
                  // the total it yields for this headcount (adult full / child half).
                  const ratePerHead = peakPerHead ?? (peakRule.surchargePerHead || 0);
                  const equiv = adultEquivalent(adultCount, childCount);
                  const total = Math.round(ratePerHead * equiv);
                  const headsZh = childCount > 0 ? `${adultCount} 成人 + ${childCount} 小童（半價）` : `${adultCount} 位`;
                  const headsEn = childCount > 0 ? `${adultCount} adults + ${childCount} kids (half)` : `${adultCount} pax`;
                  return (
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <label className="font-semibold">
                          {locale === 'zh' ? '每位附加費 $' : 'Surcharge per head $'}
                        </label>
                        <input
                          type="number" min={0}
                          value={peakPerHeadStr}
                          onChange={(e) => setPeakPerHeadStr(e.target.value)}
                          placeholder={String(peakRule.surchargePerHead || 0)}
                          className="w-24 px-2 py-1 rounded-lg border border-rose-300 bg-white text-right text-sm"
                        />
                        <span>
                          {locale === 'zh' ? `× ${headsZh} = ` : `× ${headsEn} = `}
                          <b>${total.toLocaleString()}</b>
                        </span>
                        {peakPerHead !== null ? (
                          <>
                            <span className="text-rose-600 font-bold">
                              {locale === 'zh'
                                ? (peakPerHead === 0 ? `（已豁免，預設每位 $${peakRule.surchargePerHead}）` : `（已手動調整，預設每位 $${peakRule.surchargePerHead}）`)
                                : (peakPerHead === 0 ? `(waived; default $${peakRule.surchargePerHead}/head)` : `(adjusted; default $${peakRule.surchargePerHead}/head)`)}
                            </span>
                            <button type="button" onClick={() => setPeakPerHeadStr('')} className="underline">
                              {locale === 'zh' ? '重設為預設' : 'Reset to default'}
                            </button>
                          </>
                        ) : (
                          <span className="text-rose-400">{locale === 'zh' ? '留空 = 跟規則每位自動計；填 0 = 豁免' : 'blank = rule rate; 0 = waived'}</span>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
            {/* Surface WHY this date is on weekend rate — esp. for the
             *  non-obvious cases like 2026-06-30 (Tue, eve of HKSAR Day)
             *  where admin might otherwise expect the $50 weekday rate. */}
            {peakReason && peakReason.kind === 'holiday' && (
              <p className="mt-2 text-xs text-rose-600 font-medium">
                {locale === 'zh' ? `📅 公眾假期：${peakReason.holidayName}` : `📅 Public Holiday: ${peakReason.holidayName}`}
              </p>
            )}
            {peakReason && peakReason.kind === 'holiday-eve' && (
              <p className="mt-2 text-xs text-rose-600 font-medium">
                {locale === 'zh' ? `🎉 假期前夕：明日為${peakReason.holidayName}` : `🎉 Holiday Eve: Tomorrow is ${peakReason.holidayName}`}
              </p>
            )}
          </div>

          {/* Guests — adults + children split. Hidden entirely for
            * headcount-free packages (不限人頭). */}
          {isHeadcountFreePackage ? (
          <div className="glass-card p-6">
            <h3 className="text-base font-bold mb-2 text-ink flex items-center gap-2">
              <Users size={16} className="text-pink" />
              {locale === 'zh' ? '人數' : 'Guests'}
            </h3>
            <p className="text-sm text-ink-soft">
              {locale === 'zh'
                ? '此套餐不限人頭（以場地容納上限為準），無需輸入人數。'
                : 'This package has unlimited guests (within venue capacity) — no headcount needed.'}
            </p>
          </div>
          ) : (
          <div className="glass-card p-6">
            <h3 className="text-base font-bold mb-4 text-ink flex items-center gap-2">
              <Users size={16} className="text-pink" />
              {locale === 'zh' ? '人數' : 'Guests'}
            </h3>

            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">{locale === 'zh' ? '成人' : 'Adults'}</p>
                  <p className="text-[11px] text-ink-soft">{locale === 'zh' ? '10 歲或以上' : 'Age 10+'}</p>
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => setAdultCount(Math.max(0, adultCount - 1))} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Minus size={12} /></button>
                  <input
                    type="number"
                    min={0}
                    value={adultCount}
                    onChange={(e) => setAdultCount(Math.max(0, parseInt(e.target.value) || 0))}
                    className="w-16 px-2 py-1.5 rounded-md border border-charcoal/15 text-sm bg-white/80 text-center font-bold"
                  />
                  <button type="button" onClick={() => setAdultCount(adultCount + 1)} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Plus size={12} /></button>
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 border-t border-white/40 pt-3">
                <div>
                  <p className="text-sm font-semibold">{locale === 'zh' ? '小童' : 'Children'}</p>
                  <p className="text-[11px] text-ink-soft">{locale === 'zh' ? '1-9 歲（半價）' : 'Age 1–9 (half price)'}</p>
                </div>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => setChildCount(Math.max(0, childCount - 1))} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Minus size={12} /></button>
                  <input
                    type="number"
                    min={0}
                    value={childCount}
                    onChange={(e) => setChildCount(Math.max(0, parseInt(e.target.value) || 0))}
                    className="w-16 px-2 py-1.5 rounded-md border border-charcoal/15 text-sm bg-white/80 text-center font-bold"
                  />
                  <button type="button" onClick={() => setChildCount(childCount + 1)} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Plus size={12} /></button>
                </div>
              </div>
            </div>

            <div className="mt-3 text-xs text-ink-soft flex items-center justify-between">
              <span>{locale === 'zh' ? `總人數 ${guestCount}` : `Total ${guestCount}`}</span>
              <span>{locale === 'zh' ? `計價 ${adultEquiv} 人` : `Charged ${adultEquiv}`}</span>
            </div>
            {isCommercial && (
              <p className="text-xs text-sky-700 mt-2">
                {locale === 'zh'
                  ? '商業租場：人數可以唔填（0）。場租唔受人數影響。'
                  : 'Commercial hire: the head count is optional (0). It does not affect the rent.'}
              </p>
            )}
            {venue && !isCommercial && adultEquiv < venue.capacity.min && (
              <p className="text-xs text-amber-600 mt-2 flex items-center gap-1">
                <AlertCircle size={12} />
                {locale === 'zh'
                  ? `此場地最低消費為 ${venue.capacity.min} 人計價（小童 ½）`
                  : `Min charge ${venue.capacity.min} adult-equiv (kids ½)`}
              </p>
            )}
          </div>
          )}

          {/* Add-ons */}
          <div className="glass-card p-6">
            <h3 className="text-base font-bold mb-4 text-ink">{locale === 'zh' ? '加購項目（可選）' : 'Add-ons (optional)'}</h3>
            <div className="space-y-2">
              {allAddOns().map((a) => {
                const qty = addOnQty[a.id] || 0;
                const max = a.maxQuantity ?? (a.unit === 'item' ? 5 : 1);
                const isShisha = a.id === 'shisha';
                const isCatering = a.id === 'catering';
                // Per-head add-ons (BBQ packages / hotpot packages /
                // drinks) MUST charge against the full guest count —
                // calculatePricing already multiplies by adultEquiv, so
                // the stored quantity is just a presence flag. Render
                // them as a checkbox to remove the misleading "×N"
                // affordance. Shisha is unit:'item' but uses its own
                // custom pipes/flavors UI below, so keep it on the
                // qty stepper branch.
                const isPerHead = a.unit === 'person';
                return (
                  <div key={a.id} className="rounded-xl bg-white/40 border border-white/60 overflow-hidden">
                    <div className="flex items-center gap-3 p-3">
                      <div className="flex-1">
                        <p className="font-semibold text-sm text-ink">{a.name[locale]}</p>
                        <p className="text-xs text-ink-soft">{a.description?.[locale] || ''}</p>
                        {isCatering && cateringSelection && (
                          <p className="text-xs text-pink font-semibold mt-1">
                            {locale === 'zh'
                              ? `已揀 ${(cateringSelection.dishCodes || []).length} 盤 · ${cateringSelection.tierId} · 小計 HK$${calcCateringTotal(cateringSelection, undefined, date).toLocaleString()}`
                              : `${(cateringSelection.dishCodes || []).length} portions · ${cateringSelection.tierId} · HK$${calcCateringTotal(cateringSelection, undefined, date).toLocaleString()}`}
                          </p>
                        )}
                      </div>
                      {isCatering ? (
                        <button
                          type="button"
                          onClick={() => setCateringModalOpen(true)}
                          className={`shrink-0 px-3 py-1.5 rounded-pill text-xs font-bold transition-colors ${
                            cateringSelection ? 'bg-pink text-white' : 'bg-pink/10 text-pink hover:bg-pink/20'
                          }`}
                        >
                          {cateringSelection
                            ? (locale === 'zh' ? '編輯選擇' : 'Edit')
                            : (locale === 'zh' ? '揀餐單' : 'Pick menu')}
                        </button>
                      ) : isPerHead ? (
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={qty > 0}
                            onChange={(e) =>
                              setAddOnQty({ ...addOnQty, [a.id]: e.target.checked ? 1 : 0 })
                            }
                            className="w-4 h-4 accent-accent"
                          />
                          <span className="text-xs text-ink-soft">
                            {qty > 0
                              ? partialPaxOf(a.id) > 0
                                ? (locale === 'zh' ? `只計 ${partialPaxOf(a.id)} 位` : `${partialPaxOf(a.id)} pax`)
                                : (locale === 'zh' ? `全部 ${guestCount} 人` : `All ${guestCount} guests`)
                              : (locale === 'zh' ? '勾選即按人數' : 'Tick to apply per-head')}
                          </span>
                        </label>
                      ) : (
                        <div className="flex items-center gap-1">
                          <button type="button" onClick={() => setAddOnQty({ ...addOnQty, [a.id]: Math.max(0, qty - 1) })} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Minus size={12} /></button>
                          <span className="w-7 text-center text-sm font-bold">{qty}</span>
                          <button type="button" onClick={() => setAddOnQty({ ...addOnQty, [a.id]: Math.min(max, qty + 1) })} className="p-1.5 rounded-md bg-white/80 border border-charcoal/15"><Plus size={12} /></button>
                        </div>
                      )}
                    </div>

                    {/* BBQ / hotpot packages: everyone by default, or only the
                     *  number of guests staff agreed with the customer. */}
                    {isPerHead && qty > 0 && (PARTIAL_PAX_ADDON_IDS as readonly string[]).includes(a.id) && (
                      <div className="border-t border-white/60 px-3 py-2 flex flex-wrap items-center gap-1.5 text-xs text-ink-soft bg-white/30">
                        <span>{locale === 'zh' ? '加幾多位' : 'For how many'}</span>
                        <input
                          type="number" min={1} step={0.5} inputMode="decimal"
                          value={addOnPax[a.id] || ''}
                          placeholder={locale === 'zh' ? `全部 ${guestCount} 人` : `all ${guestCount}`}
                          onChange={(e) => setAddOnPax((prev) => ({ ...prev, [a.id]: e.target.value }))}
                          className="w-24 rounded-lg border border-charcoal/15 bg-white px-2 py-1 text-xs text-ink"
                        />
                        <span>
                          {partialPaxOf(a.id) > 0
                            ? (locale === 'zh' ? `只計 ${partialPaxOf(a.id)} 位（場租仍按 ${guestCount} 人計）` : `charged for ${partialPaxOf(a.id)} (venue still ${guestCount} pax)`)
                            : (locale === 'zh' ? '留空＝全部人（小童半價）' : 'blank = everyone (children half)')}
                        </span>
                      </div>
                    )}

                    {/* 火鍋湯底 — one pick per pot (1 under 15 guests, +1
                     *  per extra soup base, 2 from 15). Optional here. */}
                    {a.id === hotpotPickerRowId && hotpotSlots > 0 && (
                      <div className="border-t border-white/60 p-3 space-y-2 bg-white/30">
                        <p className="text-xs text-ink-soft font-semibold">
                          {locale === 'zh'
                            ? `湯底（計價 ${adultEquiv} 人 · 揀 ${hotpotSlots} 個，可以揀一樣；客人未決定可以留空）`
                            : `Soup base (${adultEquiv} charged guests · pick ${hotpotSlots}, may repeat; leave blank if undecided)`}
                        </p>
                        <HotpotSoupPicker
                          slots={hotpotSlots}
                          value={hotpotSoups}
                          onChange={setHotpotSoups}
                          locale={locale}
                          size="sm"
                        />
                      </div>
                    )}

                    {/* Shisha sub-options: pipes (1 or 2) + per-head flavor +
                     *  staff setup. Mirrors the customer booking page so
                     *  admin-issued links produce identical pricing breakdown
                     *  + Booking record. Leaving flavors empty is OK — admin
                     *  can postpone the choice and fill it in later from
                     *  /admin/bookings/[id]. */}
                    {isShisha && qty > 0 && a.variants && (
                      <div className="border-t border-white/60 p-3 space-y-3 bg-white/30">
                        <div className="flex items-center gap-3 text-xs">
                          <span className="text-ink-soft font-semibold uppercase tracking-wider">
                            {locale === 'zh' ? '水煙支數' : 'Pipes'}
                          </span>
                          <div className="flex gap-1">
                            {[1, 2].slice(0, SHISHA_MAX_PIPES).map((p) => (
                              <button
                                key={p}
                                type="button"
                                onClick={() =>
                                  setShishaOptions((prev) => ({
                                    ...prev,
                                    pipes: Math.min(p, qty),
                                  }))
                                }
                                className={`px-3 py-1 rounded-md text-xs font-semibold border transition ${
                                  shishaOptions.pipes === Math.min(p, qty)
                                    ? 'bg-accent/15 border-accent text-accent'
                                    : 'bg-white border-charcoal/15 text-ink-soft hover:bg-cream'
                                }`}
                                disabled={p > qty}
                              >
                                {p}
                              </button>
                            ))}
                          </div>
                          <span className="text-[11px] text-ink-soft">
                            {locale === 'zh'
                              ? `${qty} 個煙頭（自助 DIY 換頭）`
                              : `${qty} head${qty > 1 ? 's' : ''} (DIY swap)`}
                          </span>
                        </div>

                        <div>
                          <p className="text-xs text-ink-soft font-semibold uppercase tracking-wider mb-1.5">
                            {locale === 'zh' ? '揀煙頭口味（每個頭一款）' : 'Flavor per head'}
                            <span className="text-[10px] font-normal normal-case text-ink-soft/70 ml-2">
                              {locale === 'zh' ? '可留空，之後喺預訂管理補加' : 'Optional — can fill in later'}
                            </span>
                          </p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            {Array.from({ length: qty }).map((_, headIndex) => (
                              <label
                                key={headIndex}
                                className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-white border border-charcoal/10"
                              >
                                <span className="text-[10px] font-bold text-ink-soft uppercase">
                                  #{headIndex + 1}
                                </span>
                                <select
                                  value={shishaOptions.flavors[headIndex] || ''}
                                  onChange={(e) => {
                                    const flavors = [...shishaOptions.flavors];
                                    flavors[headIndex] = e.target.value;
                                    setShishaOptions((prev) => ({ ...prev, flavors }));
                                  }}
                                  className="flex-1 text-xs bg-transparent focus:outline-none"
                                >
                                  <option value="">
                                    {locale === 'zh' ? '— 未揀（之後補）—' : '— Not picked —'}
                                  </option>
                                  {shishaFlavors().map((v) => (
                                    <option key={v.id} value={v.id}>
                                      {v.name[locale]}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ))}
                          </div>
                        </div>

                        <label className="flex items-center gap-2 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={shishaOptions.staffSetup}
                            onChange={(e) =>
                              setShishaOptions((prev) => ({
                                ...prev,
                                staffSetup: e.target.checked,
                                // Clear stale time when unchecking.
                                ...(e.target.checked ? {} : { staffSetupTime: undefined }),
                              }))
                            }
                            className="w-3.5 h-3.5 accent-accent"
                          />
                          <span className="text-ink-soft">
                            {locale === 'zh'
                              ? `人手 setup +HK$${shishaPrices().staffSetup}`
                              : `Staff setup +HK$${shishaPrices().staffSetup}`}
                          </span>
                        </label>
                        {shishaOptions.staffSetup && (
                          <div className="ml-5 mt-1 p-2 rounded-lg bg-white/60 border border-charcoal/10">
                            <label className="text-[11px] font-semibold text-ink-soft block mb-1">
                              {locale === 'zh' ? 'Setup 時間 *(booking 時段內)' : 'Setup time * (within session)'}
                            </label>
                            <select
                              value={shishaOptions.staffSetupTime || ''}
                              onChange={(e) =>
                                setShishaOptions((prev) => ({ ...prev, staffSetupTime: e.target.value || undefined }))
                              }
                              className={`w-full px-2 py-1 rounded border text-xs ${
                                shishaOptions.staffSetupTime
                                  ? 'border-charcoal/15 bg-white'
                                  : 'border-rose-300 bg-rose-50 text-rose-700'
                              }`}
                            >
                              <option value="">
                                {startTime && endTime ? `${startTime} – ${endTime}` : '請揀'}
                              </option>
                              {(() => {
                                const toMin = (s: string) => {
                                  const [h, m] = s.split(':').map(Number);
                                  return h * 60 + (m || 0);
                                };
                                const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
                                const sm = startTime ? toMin(startTime) : 8 * 60;
                                const em = endTime ? toMin(endTime) : 23 * 60 + 45;
                                const out: string[] = [];
                                for (let m = sm; m <= em; m += 15) out.push(fmt(m));
                                return out.map((t) => <option key={t} value={t}>{t}</option>);
                              })()}
                            </select>
                          </div>
                        )}

                        {/* Live shisha subtotal — same formula as the
                         *  customer booking page so admin sees the exact
                         *  number ($390 / $640 / $750 / +180 setup, etc.)
                         *  the customer will pay before saving. */}
                        <div className="flex items-center justify-between pt-2 border-t border-charcoal/10 text-xs">
                          <span className="text-ink-soft">
                            {locale === 'zh' ? 'Shisha 小計' : 'Shisha subtotal'}
                          </span>
                          <span className="font-bold text-ink">
                            HK${calcShishaPrice(
                              shishaOptions.pipes,
                              qty,
                              shishaOptions.staffSetup,
                            ).toLocaleString()}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Custom add-ons — admin-defined name + flat price. Each
             *  entry gets a `custom-<timestamp>-<idx>` id. customName +
             *  customPrice are stored on options; pricing.ts handles
             *  them via the `custom-` prefix branch. */}
            <div className="mt-4 pt-3 border-t border-dashed border-charcoal/15">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold text-ink-soft uppercase tracking-wider">
                  {locale === 'zh' ? '自訂項目' : 'Custom items'}
                </h4>
                <button
                  type="button"
                  onClick={() => {
                    const newId = `custom-${Date.now()}-${customAddOns.length}`;
                    setCustomAddOns((prev) => [...prev, { id: newId, name: '', price: 0, category: 'other' }]);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-pill bg-accent/10 text-accent text-[11px] font-semibold hover:bg-accent/20"
                >
                  <Plus size={12} />
                  {locale === 'zh' ? '新增自訂項目' : 'Add custom item'}
                </button>
              </div>
              {customAddOns.length === 0 ? (
                <p className="text-[11px] text-ink-soft/70 italic">
                  {locale === 'zh'
                    ? '冇自訂項目。撳上面個「新增」掣可以加一條（例如：4位代燒員 $1500、額外清潔費 $300）。'
                    : 'No custom items. Click "Add" to define one.'}
                </p>
              ) : (
                <div className="space-y-2">
                  {customAddOns.map((c, idx) => (
                    <div key={c.id} className="grid grid-cols-[1fr,150px,110px,48px,32px] gap-2 items-center">
                      <input
                        type="text"
                        value={c.name}
                        onChange={(e) => {
                          const next = [...customAddOns];
                          const guessed = guessCustomItemCategory(c.name) === c.category ? guessCustomItemCategory(e.target.value) : c.category;
                          next[idx] = { ...next[idx], name: e.target.value, category: guessed };
                          setCustomAddOns(next);
                        }}
                        placeholder={locale === 'zh' ? '項目名稱（例：4位代燒員）' : 'Item name'}
                        className="px-2 py-1.5 rounded-lg border border-charcoal/15 text-xs bg-white"
                      />
                      <select
                        value={c.category}
                        onChange={(e) => {
                          const next = [...customAddOns];
                          next[idx] = { ...next[idx], category: e.target.value as CustomItemCategory };
                          setCustomAddOns(next);
                        }}
                        title={locale === 'zh' ? '計入邊一欄（月結／Excel）' : 'Which sales column (month close / Excel)'}
                        className="px-2 py-1.5 rounded-lg border border-charcoal/15 text-xs bg-white"
                      >
                        {CUSTOM_ITEM_CATEGORIES.map((o) => <option key={o.key} value={o.key}>{locale === 'zh' ? o.zh : o.en}</option>)}
                      </select>
                      <input
                        type="number"
                        min={0}
                        value={c.price === 0 && c.name.trim() === '' ? '' : c.price}
                        onChange={(e) => {
                          const next = [...customAddOns];
                          next[idx] = { ...next[idx], price: Math.max(0, parseInt(e.target.value, 10) || 0) };
                          setCustomAddOns(next);
                        }}
                        placeholder="HK$"
                        className={`px-2 py-1.5 rounded-lg border text-xs text-right ${
                          c.price === 0 && c.name.trim() !== ''
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700 font-semibold'
                            : 'border-charcoal/15 bg-white'
                        }`}
                      />
                      {/* 「免費」 toggle — sets price to 0 in one click,
                       *  so CS can mark a comp without typing 0 manually
                       *  (Heidi 2026-06-22: CS promised customer some
                       *  freebies and needed an explicit "免費" option). */}
                      <button
                        type="button"
                        onClick={() => {
                          const next = [...customAddOns];
                          next[idx] = { ...next[idx], price: 0 };
                          setCustomAddOns(next);
                        }}
                        className={`px-2 py-1 rounded-lg text-[10px] font-semibold transition-colors ${
                          c.price === 0 && c.name.trim() !== ''
                            ? 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-300'
                            : 'bg-pink/10 text-pink hover:bg-pink/20'
                        }`}
                        title={locale === 'zh' ? '設為免費' : 'Mark as free'}
                      >
                        {locale === 'zh' ? '免費' : 'FREE'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setCustomAddOns(customAddOns.filter((_, i) => i !== idx))}
                        className="w-7 h-7 rounded-lg bg-rose-50 text-rose-600 hover:bg-rose-100 flex items-center justify-center"
                        title={locale === 'zh' ? '刪除' : 'Remove'}
                      >
                        <XIcon size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <label className="flex items-center gap-2 mt-4 text-sm cursor-pointer">
              <input type="checkbox" checked={hasBYOFood} onChange={(e) => setHasBYOFood(e.target.checked)} className="w-4 h-4" />
              <span className="text-ink-soft">{locale === 'zh' ? '客人會自攜食物（BYO）' : 'Customer is bringing their own food (BYO)'}</span>
            </label>
          </div>

          {/* Refundable deposit override — CS may bump the deposit
           *  above the tiered formula for higher-risk customers
           *  (Heidi 2026-06-22: "有時 admin 會評估客人比較麻煩而
           *  決定增加按金銀碼"). Leave empty to use the auto
           *  calculation; type a number to override. */}
          {!isCommercial && (
          <div className="glass-card p-6 space-y-3">
            <h3 className="text-base font-bold text-ink flex items-center gap-2">
              <Calculator size={16} className="text-pink" />
              {locale === 'zh' ? '可退按金（可手動覆寫）' : 'Refundable deposit (override optional)'}
            </h3>
            <div className="grid grid-cols-[1fr,auto] gap-2 items-center">
              <div className="text-xs text-ink-soft">
                {locale === 'zh' ? '自動計算' : 'Auto-calculated'}: <span className="font-mono">HK${securityDepositAuto.toLocaleString()}</span>
                {securityDepositOverrideNum != null && (
                  <span className={securityDepositOverrideNum >= securityDepositAuto ? 'ml-2 text-amber-700' : 'ml-2 text-rose-700'}>
                    {securityDepositOverrideNum > securityDepositAuto
                      ? (locale === 'zh' ? `→ 已覆寫至 HK$${securityDepositOverrideNum.toLocaleString()}（高於自動值 +HK$${(securityDepositOverrideNum - securityDepositAuto).toLocaleString()}）` : `→ overridden to HK$${securityDepositOverrideNum.toLocaleString()} (+HK$${(securityDepositOverrideNum - securityDepositAuto).toLocaleString()})`)
                      : securityDepositOverrideNum < securityDepositAuto
                        ? (locale === 'zh' ? `→ 已覆寫至 HK$${securityDepositOverrideNum.toLocaleString()}（低於自動值 −HK$${(securityDepositAuto - securityDepositOverrideNum).toLocaleString()}，請確認）` : `→ overridden to HK$${securityDepositOverrideNum.toLocaleString()} (lower than auto; verify)`)
                        : (locale === 'zh' ? '→ 與自動值相同' : '→ matches auto')}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  value={securityDepositOverrideInput}
                  onChange={(e) => setSecurityDepositOverrideInput(e.target.value)}
                  placeholder={locale === 'zh' ? '留空 = 自動' : 'blank = auto'}
                  className={`w-32 px-3 py-1.5 rounded-lg border text-sm text-right ${
                    securityDepositOverrideNum != null
                      ? 'border-amber-300 bg-amber-50 text-amber-800 font-semibold'
                      : 'border-charcoal/15 bg-white'
                  }`}
                />
                {securityDepositOverrideInput !== '' && (
                  <button
                    type="button"
                    onClick={() => setSecurityDepositOverrideInput('')}
                    className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-charcoal/5 text-ink-soft hover:bg-charcoal/10"
                    title={locale === 'zh' ? '清除覆寫' : 'Clear override'}
                  >
                    {locale === 'zh' ? '重設' : 'Reset'}
                  </button>
                )}
              </div>
            </div>
            <p className="text-[11px] text-ink-soft">
              {locale === 'zh'
                ? '可用喺評估客人風險較高時加碼按金（例如：高人數派對 / 過往有爭議客戶）。'
                : 'Use to bump the deposit for higher-risk customers (large groups, prior disputes, etc.).'}
            </p>
          </div>
          )}

          {/* Promo code — validated against /api/promo/validate just like
              the customer confirm page. Applied promo persists to the draft
              so the customer sees it pre-applied at claim time. */}
          <div className="glass-card p-6 space-y-3">
            <h3 className="text-base font-bold text-ink flex items-center gap-2">
              <Tag size={16} className="text-pink" />
              {locale === 'zh' ? '優惠碼（可選）' : 'Promo code (optional)'}
            </h3>
            {promo ? (
              <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                <div className="text-sm">
                  <p className="font-bold text-emerald-900 font-mono">{promo.code}</p>
                  <p className="text-xs text-emerald-700 mt-0.5">
                    {locale === 'zh' ? `折扣：HK$${promo.amount.toLocaleString()}` : `Discount: HK$${promo.amount.toLocaleString()}`}
                    {promo.freeDrinks ? (locale === 'zh' ? '．免費飲品' : ' · free drinks') : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { setPromo(null); setPromoInput(''); setPromoError(null); }}
                  className="p-1 rounded-md text-ink-soft hover:bg-white"
                  aria-label="Clear promo"
                >
                  <XIcon size={14} />
                </button>
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  value={promoInput}
                  onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                  placeholder={locale === 'zh' ? '輸入優惠碼' : 'Enter code'}
                  className="flex-1 px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 font-mono tracking-wider"
                />
                <button
                  type="button"
                  onClick={handleApplyPromo}
                  disabled={promoChecking || !promoInput.trim()}
                  className="px-4 py-2 rounded-xl bg-gradient-pink text-white text-sm font-semibold disabled:opacity-40"
                >
                  {promoChecking ? <Loader2 size={14} className="animate-spin" /> : (locale === 'zh' ? '應用' : 'Apply')}
                </button>
              </div>
            )}
            {promoError && <p className="text-xs text-rose-500">{promoError}</p>}
          </div>

          {/* 折扣優惠 — private deal agreed on WhatsApp, typed by staff.
              Deducted from the subtotal (deposit + balance follow) and shown
              as its own line on the claim page, payment page, 會員中心,
              emails and receipts. */}
          <div className="glass-card p-6 space-y-3 border-2 border-emerald-200/70">
            <h3 className="text-base font-bold text-ink flex items-center gap-2">
              🎁 {locale === 'zh' ? '折扣優惠（私下額外優惠，可選）' : 'Discount (private deal, optional)'}
            </h3>
            <p className="text-xs text-ink-soft -mt-1">
              {locale === 'zh'
                ? '揀一種方式輸入。會即時反映喺右邊費用摘要、客人嘅 claim 頁／付款頁／會員中心同收據。可同優惠碼同時使用。'
                : 'Pick one form. It is reflected in the price summary, the customer claim / payment pages, My Bookings and receipts. Can be combined with a promo code.'}
            </p>
            <div className="flex flex-wrap gap-2 text-xs">
              {([
                ['none', locale === 'zh' ? '冇折扣' : 'None'],
                ['cash', locale === 'zh' ? '現金扣減（HK$）' : 'Cash off (HK$)'],
                ['rent_pct', locale === 'zh' ? '場租折扣（%）' : 'Rent discount (%)'],
                ['all_pct', locale === 'zh' ? '全單折扣（%）' : 'Whole-bill discount (%)'],
              ] as const).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => { setDiscMode(v); if (v === 'none') setDiscValue(''); }}
                  className={`px-3 py-1.5 rounded-pill font-semibold border-2 ${discMode === v ? 'border-emerald-500 bg-emerald-100 text-emerald-800' : 'border-charcoal/15 bg-white/85 text-ink-soft'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {discMode !== 'none' && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    max={discMode === 'cash' ? undefined : 100}
                    step={discMode === 'cash' ? 1 : 0.5}
                    value={discValue}
                    onChange={(e) => setDiscValue(e.target.value)}
                    placeholder={discMode === 'cash' ? '500' : '10'}
                    className="w-28 px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 text-right"
                  />
                  <span className="text-sm text-ink-soft">{discMode === 'cash' ? 'HK$' : '%'}</span>
                  <input
                    value={discNote}
                    onChange={(e) => setDiscNote(e.target.value)}
                    maxLength={200}
                    placeholder={locale === 'zh' ? '備注（例如：熟客優惠、滿 30 人優惠）' : 'Note (e.g. returning-customer deal)'}
                    className="flex-1 min-w-[12rem] px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                  />
                </div>
                <p className="text-xs text-emerald-700">
                  {adminDiscountHkd > 0
                    ? (locale === 'zh'
                        ? `折扣金額：−HK$${adminDiscountHkd.toLocaleString()}${discMode === 'rent_pct' ? `（只計場租 HK$${discountBaseCharge.toLocaleString()}，加購照原價）` : discMode === 'all_pct' ? `（計全單 HK$${subtotalAfterPackage.toLocaleString()}）` : ''}；按金唔會打折`
                        : `Discount: −HK$${adminDiscountHkd.toLocaleString()}${discMode === 'rent_pct' ? ` (rent HK$${discountBaseCharge.toLocaleString()} only; add-ons at full price)` : ''}; the security deposit is never discounted`)
                    : (locale === 'zh' ? '輸入數值後會顯示折扣金額' : 'Enter a value to see the discount')}
                </p>
              </>
            )}
          </div>

          {/* Customer info */}
          <div className="glass-card p-6 space-y-3">
            <h3 className="text-base font-bold text-ink">
              {mode === 'direct'
                ? (locale === 'zh' ? '客人資料（姓名必填）' : 'Customer info (name required)')
                : (locale === 'zh' ? '客人資料（選填）' : 'Customer info (optional)')}
            </h3>
            <p className="text-xs text-ink-soft -mt-2">
              {locale === 'zh' ? '只係畀 staff 內部記錄。客人撳 link 登入時，佢會用自己嘅電話 / email。' : 'For internal staff record only. Customer enters their own contact when they sign in.'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={locale === 'zh' ? '客人姓名' : 'Customer name'} className="px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85" />
              <input value={customerWhatsapp} onChange={(e) => setCustomerWhatsapp(e.target.value)} placeholder={locale === 'zh' ? 'WhatsApp（用嚟發 link）' : 'WhatsApp (to send link)'} className={`px-3 py-2 rounded-xl border-2 text-sm bg-white/85 ${customerWhatsapp && !whatsappValid ? 'border-rose-300' : 'border-charcoal/15'}`} />
              <input value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} placeholder="Email" type="email" className="px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 sm:col-span-2" />
            </div>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={locale === 'zh' ? '備註（會喺客人 claim 頁顯示）' : 'Notes (shown on the customer claim page)'} rows={3} className="w-full px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85 resize-none" />
          </div>

          {/* Direct mode: channel + received payments — the whole point of
            * recording offline bookings is that channel (行家/Reubird →
            * Phase-2 commission) and money received land in the system. */}
          {mode === 'direct' && (
            <div className="glass-card p-6 space-y-4 border-2 border-pink/20">
              <div>
                <h3 className="text-base font-bold text-ink mb-1">{locale === 'zh' ? '來源渠道' : 'Channel'}</h3>
                <div className="flex gap-2 flex-wrap">
                  <select
                    value={directChannel}
                    onChange={(e) => setDirectChannel(e.target.value)}
                    className="px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                  >
                    {channelOptions.map((o) => (
                      <option key={o.id} value={o.id}>{o[locale]}</option>
                    ))}
                    <option value="loyalty_member">{locale === 'zh' ? '🌟 老會員' : '🌟 Returning'}</option>
                    <option value="__custom__">{locale === 'zh' ? '自訂…' : 'Custom…'}</option>
                  </select>
                  {directChannel === '__custom__' && (
                    <input
                      value={directChannelCustom}
                      onChange={(e) => setDirectChannelCustom(e.target.value)}
                      placeholder={locale === 'zh' ? '渠道名稱' : 'Channel name'}
                      className="flex-1 min-w-[140px] px-3 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85"
                    />
                  )}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-base font-bold text-ink">{locale === 'zh' ? '已收款項' : 'Payments received'}</h3>
                  <button
                    type="button"
                    onClick={() => setDirectPayments((prev) => [...prev, { date: new Date().toISOString().slice(0, 10), method: 'fps', amount: '' }])}
                    className="text-xs text-pink hover:underline flex items-center gap-1"
                  >
                    <Plus size={12} /> {locale === 'zh' ? '加一筆' : 'Add'}
                  </button>
                </div>
                <div className="space-y-2">
                  {directPayments.map((r, i) => (
                    <div key={i} className="grid grid-cols-[130px,110px,1fr,32px] gap-2 items-center">
                      <input type="date" value={r.date}
                        onChange={(e) => setDirectPayments((prev) => prev.map((x, idx) => idx === i ? { ...x, date: e.target.value } : x))}
                        className="px-2.5 py-2 rounded-xl border-2 border-charcoal/15 text-xs bg-white/85" />
                      <select value={r.method}
                        onChange={(e) => setDirectPayments((prev) => prev.map((x, idx) => idx === i ? { ...x, method: e.target.value as typeof r.method } : x))}
                        className="px-2.5 py-2 rounded-xl border-2 border-charcoal/15 text-xs bg-white/85">
                        <option value="fps">FPS</option>
                        
                        <option value="cash">{locale === 'zh' ? '現金' : 'Cash'}</option>
                        <option value="kpay">KPay</option>
                        <option value="other">{locale === 'zh' ? '其他' : 'Other'}</option>
                      </select>
                      <input type="number" min={0} value={r.amount} placeholder="HK$"
                        onChange={(e) => setDirectPayments((prev) => prev.map((x, idx) => idx === i ? { ...x, amount: e.target.value } : x))}
                        className="px-2.5 py-2 rounded-xl border-2 border-charcoal/15 text-sm bg-white/85" />
                      <button type="button"
                        onClick={() => setDirectPayments((prev) => prev.filter((_, idx) => idx !== i))}
                        className="w-8 h-8 rounded-lg bg-rose-50 text-rose-500 flex items-center justify-center">
                        <Minus size={12} />
                      </button>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-ink-soft mt-2">
                  {locale === 'zh'
                    ? `已收合計 HK$${directPayments.reduce((t, r) => t + (parseFloat(r.amount) || 0), 0).toLocaleString()}（記住連按金都計埋）。收齊 = 訂單即確認；未收齊會顯示尾數。`
                    : `Total received HK$${directPayments.reduce((t, r) => t + (parseFloat(r.amount) || 0), 0).toLocaleString()} (include the deposit). Full amount = confirmed; shortfall shows as balance.`}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Sticky pricing summary */}
        <div className="lg:col-span-1">
          <div className="glass-strong rounded-3xl p-6 lg:sticky lg:top-28">
            <h3 className="text-base font-bold mb-3 text-ink">{locale === 'zh' ? '費用摘要' : 'Price summary'}</h3>
            {pricing ? (
              <>
                <div className="space-y-1.5 text-sm mb-4">
                  {isAirbnb ? (
                    <>
                      <div className="flex justify-between gap-2">
                        <span className="text-ink-soft">🏠 {locale === 'zh' ? 'Airbnb 長租總額' : 'Airbnb rental'}</span>
                        <span className="font-medium text-ink">${airbnbRentNum.toLocaleString()}</span>
                      </div>
                      {airbnbExtrasNum > 0 && (
                        <div className="flex justify-between gap-2">
                          <span className="text-ink-soft">{locale === 'zh' ? '額外附加費' : 'Extras'}</span>
                          <span className="font-medium text-ink">${airbnbExtrasNum.toLocaleString()}</span>
                        </div>
                      )}
                    </>
                  ) : selectedPackage ? (
                    <>
                      <div className="flex justify-between gap-2">
                        <span className="text-ink-soft">
                          {selectedPackage.name[locale]}
                          {selectedPackage.basePax != null && (
                            <span className="text-xs text-ink-soft opacity-70 ml-1">
                              ({locale === 'zh' ? `包含 ${selectedPackage.basePax} 人` : `${selectedPackage.basePax} pax included`})
                            </span>
                          )}
                        </span>
                        <span className="font-medium text-ink">${selectedPackage.price.toLocaleString()}</span>
                      </div>
                      {extraPaxCharge > 0 && (
                        <div className="flex justify-between gap-2 text-ink-soft text-xs">
                          <span>
                            {locale === 'zh'
                              ? `額外 ${guestCount - (selectedPackage.basePax || 0)} 人 × $${selectedPackage.extraPaxPrice}`
                              : `+${guestCount - (selectedPackage.basePax || 0)} pax × $${selectedPackage.extraPaxPrice}`}
                          </span>
                          <span>+${extraPaxCharge.toLocaleString()}</span>
                        </div>
                      )}
                    </>
                  ) : (
                    pricing.breakdown.map((b, i) => (
                      <div key={i} className="flex justify-between gap-2">
                        <span className="text-ink-soft">{b.label[locale]}</span>
                        <span className="font-medium text-ink">${b.amount.toLocaleString()}</span>
                      </div>
                    ))
                  )}
                  {selectedPackage && pricing.addOnTotal > 0 && (
                    <div className="flex justify-between gap-2 text-ink-soft text-xs">
                      <span>{locale === 'zh' ? '額外加購' : 'Extra add-ons'}</span>
                      <span>+${pricing.addOnTotal.toLocaleString()}</span>
                    </div>
                  )}
                  {promo && (
                    <div className="flex justify-between gap-2 text-emerald-600">
                      <span>{locale === 'zh' ? `優惠 ${promo.code}` : `Promo ${promo.code}`}</span>
                      <span>−${promo.amount.toLocaleString()}</span>
                    </div>
                  )}
                  {adminDiscountHkd > 0 && (
                    <div className="flex justify-between gap-2 text-emerald-600">
                      <span>🎁 {locale === 'zh' ? '折扣優惠' : 'Discount'}{adminDiscount?.note ? `（${adminDiscount.note}）` : ''}</span>
                      <span>−${adminDiscountHkd.toLocaleString()}</span>
                    </div>
                  )}
                </div>
                <div className="border-t border-white/60 pt-3 space-y-1 text-sm">
                  <div className="flex justify-between">
                    <span className="text-ink-soft">{locale === 'zh' ? '小計' : 'Subtotal'}</span>
                    <span className="font-bold text-ink">HK${effectiveSubtotal.toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-ink-soft">{locale === 'zh' ? '可退按金' : 'Refundable deposit'}</span>
                    <span className="font-medium text-ink">HK${securityDeposit.toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between border-t border-white/60 pt-2">
                    <span className="text-ink-soft">{locale === 'zh' ? '總計' : 'Grand total'}</span>
                    <span className="font-bold text-ink">HK${grandTotal.toLocaleString()}</span>
                  </div>
                  {balanceDue > 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-ink-soft">{locale === 'zh' ? '尾數（活動前 2 日找清）' : 'Balance (due 2d before)'}</span>
                      <span className="text-ink-soft">HK${balanceDue.toLocaleString()}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-base pt-2 border-t border-white/60">
                    <span className="text-ink-soft">{locale === 'zh' ? '客人首期' : 'Customer pays now'}</span>
                    <span className="font-bold font-display text-gradient-pink">HK${deposit.toLocaleString()}</span>
                  </div>
                </div>
              </>
            ) : (
              <p className="text-sm text-ink-soft">{locale === 'zh' ? '揀好所有資料先見到價錢' : 'Fill in details to see pricing'}</p>
            )}

            <button
              onClick={mode === 'direct' ? handleDirectSubmit : handleSubmit}
              disabled={!canSubmit || (mode === 'direct' && !customerName.trim())}
              className="btn-primary w-full justify-center mt-6 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <LinkIcon size={16} />}
              {submitting
                ? (locale === 'zh' ? '建立中…' : 'Creating…')
                : mode === 'direct'
                  ? (locale === 'zh' ? '直接建立訂單' : 'Record booking')
                  : (locale === 'zh' ? '產生連結' : 'Generate link')}
              {!submitting && mode === 'link' && <Clock size={14} className="opacity-70" />}
            </button>
            <p className="text-[11px] text-ink-soft mt-2 text-center">
              {mode === 'direct'
                ? (locale === 'zh' ? '即時確認 + 鎖時段 + 計入財務報表' : 'Instantly confirmed, slot locked, counted in finance')
                : (locale === 'zh' ? '連結 8 小時內有效；不設留位，先付款先得' : 'Link valid 8h; no slot hold, first to pay confirms')}
            </p>
          </div>
        </div>
      </div>

      <CateringPickerModal
        open={cateringModalOpen}
        initial={cateringSelection || undefined}
        locale={locale}
        bookingDate={date}
        bookingStartTime={startTime}
        bookingEndTime={endTime}
        onClose={() => setCateringModalOpen(false)}
        onSave={(sel) => {
          setCateringSelection(sel);
          setAddOnQty((prev) => ({ ...prev, catering: 1 }));
          setCateringModalOpen(false);
        }}
        onRemove={() => {
          setCateringSelection(null);
          setAddOnQty((prev) => ({ ...prev, catering: 0 }));
          setCateringModalOpen(false);
        }}
      />
    </div>
  );
}
