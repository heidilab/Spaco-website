'use client';
import { useBookingRules } from '@/lib/bookingRulesClient';

import { useTranslations, useLocale } from 'next-intl';
import { Link } from '@/i18n/routing';
import { useParams } from 'next/navigation';
import { useState, useMemo, useEffect } from 'react';
import { getVenueBySlug } from '@/lib/venues';
import { addOns, allAddOns, calculatePricing, noBBQVenues, freeDrinksVenues, addOnUnitPrice, addOnAvailableAt, addOnMenu, calcShishaPrice, SHISHA_MAX_PIPES, subtractHours, shishaPrices, shishaFlavors as shishaFlavorOptions, shishaDescription,
} from '@/lib/pricing';
import { useAddOnConfig } from '@/lib/addOnConfigClient';
import { isCustomAddOnId } from '@/lib/addOnConfig';
import {
  HOTPOT_EXTRA_SOUP_ID, HOTPOT_MIN_ADVANCE_DAYS, HOTPOT_TWO_SOUP_MIN_EQUIV,
  hotpotPackageEntry, hotpotSelectionError, hotpotSoupSlots, isHotpotAddOn, isHotpotPackage,
  normalizeHotpotAddOns, withHotpotSoups,
} from '@/lib/hotpot';
import HotpotSoupPicker from '@/components/booking/HotpotSoupPicker';
import type { AddOnOptions, Venue, PeakDayConfig } from '@/types';
import { getPeakDay } from '@/lib/peakDays';
import { resolvePeakRule, effectiveMinGuests, effectiveMinHours, fullFloorSplitBlocked } from '@/lib/peakDayRules';
import { loadAllVenues, conflictIdsFor, venuesSnapshot } from '@/lib/venueRegistry';
import {
  ArrowLeft, ArrowRight, Calendar, Clock, Users,
  Plus, Minus, AlertCircle, Check, Info, MessageCircle,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { notFound } from 'next/navigation';
import SplitHeading from '@/components/ui/SplitHeading';
import { getHoliday } from '@/lib/hkHolidays';
import HolidayDatePicker from '@/components/booking/HolidayDatePicker';
import CateringPickerModal, { type CateringSelection } from '@/components/booking/CateringPickerModal';
import { calcCateringTotal } from '@/lib/pricing';
import { useAuth } from '@/contexts/AuthContext';
import { getUserProfile, updateUserWhatsapp, getBlockedSlots } from '@/lib/firestore';
import { venuesSharingSpace } from '@/lib/venues';
import type { BlockedSlot } from '@/types';
import { saveBookingCheckoutDraft } from '@/lib/bookingCheckoutDraft';
import { isValidHkPhone, formatHkPhone, normalizeHkPhone } from '@/lib/whatsapp';
import AuthModal from '@/components/auth/AuthModal';
import { useRouter } from '@/i18n/routing';

/** The two hotpot packages — one card each on the booking form. */
const HOTPOT_PACKAGE_CARDS = [
  { id: 'hotpot-standard', title: { zh: '火鍋標準套餐', en: 'Hotpot Standard' } },
  { id: 'hotpot-seafood',  title: { zh: '海鮮火鍋套餐', en: 'Seafood Hotpot' } },
];

/** Venue-resolution wrapper — resolves the venue (static instantly,
 *  registry override / dynamic-only venues async) BEFORE mounting the
 *  booking form, so the form component's hook order never changes
 *  (React #310). */
export default function BookingPage() {
  const params = useParams();
  const slug = params.branchSlug as string;
  const staticVenue = getVenueBySlug(slug);
  const [dynVenue, setDynVenue] = useState<Venue | null>(null);
  const [dynLoaded, setDynLoaded] = useState(false);
  useEffect(() => {
    loadAllVenues()
      .then((list) => setDynVenue(list.find((v) => v.slug === slug) || null))
      .finally(() => setDynLoaded(true));
  }, [slug]);
  const venue = dynVenue ?? staticVenue;

  if (!staticVenue && dynLoaded && !dynVenue) {
    notFound();
  }
  if (!venue) {
    return <div className="pt-28 min-h-screen" />;
  }
  if (venue.active === false) {
    notFound();
  }
  // key: remount the form if the venue identity changes underneath.
  return <BookingPageInner key={venue.id} venue={venue} />;
}

function BookingPageInner({ venue }: { venue: Venue }) {
  const params = useParams();
  const locale = useLocale() as 'zh' | 'en';
  // 附加服務管理 settings: which add-ons are offered here, at what price,
  // with which menu. Re-renders once loaded.
  const addOnCfgVersion = useAddOnConfig();
  useBookingRules(); // 預訂規則: deposit tiers, instalment
  const t = useTranslations('booking');
  const { user } = useAuth();
  const router = useRouter();
  const slug = params.branchSlug as string;

  // Booking state.
  // Start time is picked in 15-minute increments (08:00, 08:15, … 23:45).
  // Duration is picked as a WHOLE number of hours — staff policy. End time
  // is computed from start + hours so we keep the 15-minute offset on both
  // ends (e.g. 19:15 + 5h = 00:15 next day, never 00:30 / 00:45).
  const [selectedDate, setSelectedDate] = useState('');
  const [startTime, setStartTime] = useState('19:00');
  const [hours, setHours] = useState<number>(5);
  // Set min-date on client only — avoids SSR / client time mismatch
  const [minDate, setMinDate] = useState<string>('');
  useEffect(() => {
    setMinDate(new Date().toISOString().split('T')[0]);
  }, []);
  // Adults / children split. Children (1–9 yo) count as 0.5 adult-equivalent
  // for the minimum-charge check and pay half on per-head charges (rental,
  // BBQ, hotpot, drinks). Total head count = adults + children.
  const [adultCount, setAdultCount] = useState(venue.minGuests.weekday);
  const [childCount, setChildCount] = useState(0);
  const guestCount = adultCount + childCount;
  const adultEquiv = adultCount + 0.5 * childCount;
  const [selectedAddOns, setSelectedAddOns] = useState<{ id: string; quantity: number; options?: AddOnOptions }[]>([]);
  // 特別日子 (admin-configured peak day) for the selected date — per-head
  // surcharge + possibly raised minimums, resolved for THIS venue.
  const [peakCfg, setPeakCfg] = useState<PeakDayConfig | null>(null);
  useEffect(() => {
    if (!selectedDate) { setPeakCfg(null); return; }
    let stale = false;
    getPeakDay(selectedDate).then((c) => { if (!stale) setPeakCfg(c); });
    return () => { stale = true; };
  }, [selectedDate]);
  const peakRule = useMemo(() => resolvePeakRule(peakCfg, venue.id), [peakCfg, venue]);
  // 全場優先: a part room (Room A / B of any branch with a 全層) is
  // rejected separately until the release day. Room relationships from
  // 分店管理 (loaded above; static rooms until then).
  const splitBlocked = useMemo(() => fullFloorSplitBlocked(peakCfg, venue.id, venuesSnapshot()), [peakCfg, venue]);
  const [hasBYOFood, setHasBYOFood] = useState(false);
  const [, setShowGrillWarning] = useState(false);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [expandedMenu, setExpandedMenu] = useState<string | null>(null);

  // WhatsApp contact — required for booking confirmation. Pre-filled from
  // the user's saved profile so they can confirm or edit on each new booking.
  const [whatsappPhone, setWhatsappPhone] = useState('');
  const [savedWhatsappPhone, setSavedWhatsappPhone] = useState('');
  // True once the user has explicitly confirmed (or changed) the saved number
  const [whatsappConfirmed, setWhatsappConfirmed] = useState(false);

  // Booking submission state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  useEffect(() => {
    if (!user) return;
    getUserProfile(user.uid).then((p) => {
      if (!p) return;
      const stored = (p as { whatsappPhone?: string }).whatsappPhone || '';
      if (stored) {
        setSavedWhatsappPhone(stored);
        setWhatsappPhone(stored);
      }
    });
  }, [user]);

  const isWhatsappValid = isValidHkPhone(whatsappPhone);
  // The customer must either confirm a previously-saved number unchanged,
  // or supply a brand-new valid number.
  const whatsappReady =
    isWhatsappValid && (whatsappConfirmed || normalizeHkPhone(whatsappPhone) !== normalizeHkPhone(savedWhatsappPhone) || !savedWhatsappPhone);

  // Determine if peak day — charged at weekend rate.
  // Peak = Fri/Sat OR a HK public holiday OR the day BEFORE a public holiday.
  // Date arithmetic uses `${date}T00:00:00` (LOCAL midnight) + local
  // component reassembly to avoid the toISOString-rolls-back-to-UTC
  // bug that previously made some HKT dates miss the eve check.
  const calendarWeekend = useMemo(() => {
    if (!selectedDate) return false;
    const day = new Date(`${selectedDate}T00:00:00`).getDay();
    if (day === 5 || day === 6) return true;
    if (getHoliday(selectedDate)?.type === 'public') return true;
    const next = new Date(`${selectedDate}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    if (getHoliday(nextStr)?.type === 'public') return true;
    return false;
  }, [selectedDate]);
  // 特別日子剔咗「假日價」→ 平日照計週末 tier（$58/位/小時 嗰級）。
  const isWeekend = calendarWeekend || !!peakRule?.forceWeekendRate;

  // For UI labelling — distinguish the actual reason for peak pricing
  const peakReason = useMemo(() => {
    if (!selectedDate) return null;
    const day = new Date(`${selectedDate}T00:00:00`).getDay();
    if (day === 5) return 'friday';
    if (day === 6) return 'saturday';
    if (getHoliday(selectedDate)?.type === 'public') return 'holiday';
    const next = new Date(`${selectedDate}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    if (getHoliday(nextStr)?.type === 'public') return 'holiday-eve';
    return null;
  }, [selectedDate]);

  // Whole-day difference between today and the selected booking date.
  // Returns Infinity if no date selected, so add-ons aren't blocked
  // before the user picks a day.
  const daysUntilBooking = useMemo(() => {
    if (!selectedDate) return Infinity;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const target = new Date(selectedDate);
    target.setHours(0, 0, 0, 0);
    return Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
  }, [selectedDate]);

  // BBQ / Hotpot / Shisha must be ordered at least 2 calendar days
  // before the booking date (e.g. ordering today for tomorrow → blocked).
  const tooSoonForExtras = daysUntilBooking < 2;

  // Add-on ids that require 2-day advance ordering (food / shisha)
  const needsAdvanceIds = useMemo(
    () => new Set(['bbq-standard', 'bbq-premium', 'bbq-grill', 'hotpot-standard', 'hotpot-seafood', 'hotpot-extra-soup', 'shisha']),
    []
  );

  // If the date moves to within 2 days, automatically deselect anything
  // that needs advance ordering — and surface a one-time warning.
  useEffect(() => {
    if (!tooSoonForExtras) return;
    setSelectedAddOns((prev) => prev.filter((a) => !needsAdvanceIds.has(a.id)));
    setHasBYOFood(false);
  }, [tooSoonForExtras, needsAdvanceIds]);

  // Hotpot needs ONE MORE day than the other food add-ons: at least 3
  // calendar days before the event (Heidi 2026-11-10). A date inside that
  // window greys out the hotpot cards and deselects any hotpot item.
  const tooSoonForHotpot = daysUntilBooking < HOTPOT_MIN_ADVANCE_DAYS;
  useEffect(() => {
    if (!tooSoonForHotpot) return;
    setSelectedAddOns((prev) => (prev.some((a) => isHotpotAddOn(a.id)) ? prev.filter((a) => !isHotpotAddOn(a.id)) : prev));
  }, [tooSoonForHotpot]);

  // Auto-adjust guest count when date changes. Peak days may RAISE the
  // venue's minimums (never lower them).
  const minGuests = effectiveMinGuests(isWeekend ? venue.minGuests.weekend : venue.minGuests.weekday, peakRule);
  const minHours = effectiveMinHours(isWeekend ? venue.minHours.weekend : venue.minHours.weekday, peakRule);

  // When date changes (and weekday/weekend tier with it), bump adult count
  // up so adult-equivalent meets the new minimum. Children count unchanged.
  useEffect(() => {
    if (!selectedDate) return;
    setAdultCount((prevAdults) => {
      const equiv = prevAdults + 0.5 * childCount;
      if (equiv >= minGuests) return prevAdults;
      // Need (minGuests - 0.5 × childCount) adults at minimum.
      return Math.ceil(minGuests - 0.5 * childCount);
    });
  }, [selectedDate, minGuests, childCount]);

  // End time derived from start + hours. Preserves the 15-minute offset,
  // so 19:15 + 5h becomes 00:15 the next day (never 00:30 / 00:45).
  const endTime = useMemo(() => {
    const [sh, sm] = startTime.split(':').map(Number);
    const total = sh * 60 + sm + hours * 60;
    const eh = Math.floor(total / 60) % 24;
    const em = total % 60;
    return `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
  }, [startTime, hours]);

  // Cross-midnight detection: total minutes past midnight ≥ 24h.
  const isOvernight = useMemo(() => {
    const [sh, sm] = startTime.split(':').map(Number);
    return sh * 60 + sm + hours * 60 >= 24 * 60;
  }, [startTime, hours]);

  // End date (YYYY-MM-DD) when the booking crosses midnight. We assemble
  // the date from local components — toISOString() rolls back to UTC and
  // would land on the previous day for HKT users.
  const endDate = useMemo(() => {
    if (!selectedDate || !isOvernight) return null;
    const d = new Date(`${selectedDate}T00:00:00`);
    d.setDate(d.getDate() + 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }, [selectedDate, isOvernight]);

  // Last-minute booking guard. CS handles same-day late-night and
  // <4-hour-notice bookings over WhatsApp because there's no time for
  // the cleaning + setup flow to complete safely. Two triggers:
  //   - Same-day booking that STARTS at 22:00 or later (late-night)
  //   - Any booking whose start is within 4 hours of "now"
  // Both surface the same red banner + WhatsApp CTA and block proceed.
  const lastMinuteBlocker = useMemo<null | 'too_soon' | 'late_night'>(() => {
    if (!selectedDate) return null;
    const startMs = new Date(`${selectedDate}T${startTime}:00+08:00`).getTime();
    const now = Date.now();
    if (startMs - now < 4 * 60 * 60 * 1000) return 'too_soon';
    // "Today" in HKT — derive from a UTC+8 shifted Date so we compare
    // calendar days correctly even when the browser locale isn't HKT.
    const todayHkt = new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (selectedDate === todayHkt) {
      const sh = Number(startTime.split(':')[0]);
      if (sh >= 22) return 'late_night';
    }
    return null;
  }, [selectedDate, startTime]);

  // Pricing calculation
  const pricing = useMemo(() => {
    // 到會 is priced for the delivery date (按送貨日期折扣) — pass it through.
    return calculatePricing(venue, isWeekend, Math.max(hours, minHours), guestCount, selectedAddOns, childCount, peakRule?.surchargePerHead || 0, undefined, undefined, selectedDate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venue, isWeekend, hours, minHours, guestCount, childCount, selectedAddOns, peakRule, addOnCfgVersion, selectedDate]);

  // Pre-fill from the address (CS Hub 報價 link, 2026-12-06):
  // ?date=YYYY-MM-DD&start=HH:MM&hours=5&guests=25&extras=bbq-standard,bbq-grill:2
  // Read once on mount; anything malformed is ignored and the form
  // keeps its defaults. The usual validation still runs on every field.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search);
    const date = q.get('date') || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) setSelectedDate(date);
    const start = q.get('start') || '';
    if (/^([01]\d|2[0-3]):(00|15|30|45)$/.test(start)) setStartTime(start);
    const h = Number(q.get('hours'));
    if (Number.isInteger(h) && h >= 1 && h <= 14) setHours(h);
    const g = Number(q.get('guests'));
    if (Number.isInteger(g) && g >= 1 && g <= 500) setAdultCount(g);
    const extras = (q.get('extras') || '').split(',').map((t) => t.trim().split(':')[0].toLowerCase()).filter((id) => /^[a-z0-9-]+$/.test(id));
    if (extras.length) setSelectedAddOns(extras.map((id) => ({ id, quantity: 1 })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Add-on toggle
  const toggleAddOn = (id: string) => {
    const existing = selectedAddOns.find((a) => a.id === id);
    if (existing) {
      setSelectedAddOns(selectedAddOns.filter((a) => a.id !== id));
    } else {
      if (id === 'bbq-standard' || id === 'bbq-premium') {
        setSelectedAddOns([
          ...selectedAddOns.filter((a) => a.id !== 'bbq-standard' && a.id !== 'bbq-premium' && a.id !== 'bbq-grill'),
          { id, quantity: 1 },
        ]);
      } else {
        setSelectedAddOns([...selectedAddOns, { id, quantity: 1 }]);
      }
    }
  };

  // BYO Food handler
  const handleBYOFood = (checked: boolean) => {
    setHasBYOFood(checked);
    const hasBBQPackage = selectedAddOns.some(
      (a) => a.id === 'bbq-standard' || a.id === 'bbq-premium'
    );
    if (checked && !hasBBQPackage) {
      setShowGrillWarning(true);
      if (!selectedAddOns.find((a) => a.id === 'bbq-grill')) {
        setSelectedAddOns([...selectedAddOns, { id: 'bbq-grill', quantity: 1 }]);
      }
    } else {
      setShowGrillWarning(false);
    }
  };

  // Grill quantity
  const grillQuantity = selectedAddOns.find((a) => a.id === 'bbq-grill')?.quantity || 0;
  const setGrillQuantity = (qty: number) => {
    if (qty <= 0) {
      if (hasBYOFood) return;
      setSelectedAddOns(selectedAddOns.filter((a) => a.id !== 'bbq-grill'));
    } else {
      const capped = Math.min(qty, 2);
      const existing = selectedAddOns.find((a) => a.id === 'bbq-grill');
      if (existing) {
        setSelectedAddOns(selectedAddOns.map((a) => a.id === 'bbq-grill' ? { ...a, quantity: capped } : a));
      } else {
        setSelectedAddOns([...selectedAddOns, { id: 'bbq-grill', quantity: capped }]);
      }
    }
  };

  // ─── Hotpot soup bases (火鍋湯底) ───
  // The picks live on the hotpot package's own entry (options.soupBases)
  // so they travel with the booking to the supplier order. Rules in
  // lib/hotpot.ts: the CHARGED headcount (adultEquiv — a child counts ½)
  // decides it: under 15 → 1 soup (+$108 for an extra), 15 or more → two.
  const hotpotTwoIncluded = adultEquiv >= HOTPOT_TWO_SOUP_MIN_EQUIV;
  const hotpotSlots = hotpotSoupSlots(adultEquiv, selectedAddOns);
  const hotpotSoupPicks = hotpotPackageEntry(selectedAddOns)?.options?.soupBases || [];
  const hasExtraSoup = selectedAddOns.some((a) => a.id === HOTPOT_EXTRA_SOUP_ID);
  // A hotpot package can't go through without one soup picked per pot.
  const hotpotSoupOK = hotpotSelectionError(selectedAddOns, adultEquiv) === null;

  // Nothing is paid yet on this form, so the selection simply follows the
  // headcount: once it reaches 15 the extra soup base is not charged (two
  // are included), and picks beyond the pots allowed are trimmed. Returns
  // the same array when nothing changes (no re-render).
  useEffect(() => {
    setSelectedAddOns((prev) => normalizeHotpotAddOns(prev, adultEquiv));
  }, [adultEquiv, selectedAddOns]);

  /** Standard ↔ seafood are mutually exclusive. Switching between them
   *  keeps the soup picks; unticking the package clears soup + extra soup. */
  const toggleHotpotPackage = (id: string) => {
    if (tooSoonForHotpot) return; // under 3 days' notice — cards are locked
    const current = hotpotPackageEntry(selectedAddOns);
    const withoutPackage = selectedAddOns.filter((a) => !isHotpotPackage(a.id));
    if (current?.id === id) {
      setSelectedAddOns(withoutPackage.filter((a) => a.id !== HOTPOT_EXTRA_SOUP_ID));
      return;
    }
    const soupBases = current?.options?.soupBases;
    setSelectedAddOns([
      ...(current ? withoutPackage : withoutPackage.filter((a) => a.id !== HOTPOT_EXTRA_SOUP_ID)),
      { id, quantity: 1, ...(soupBases ? { options: { soupBases } } : {}) },
    ]);
  };
  const setHotpotSoups = (next: string[]) => setSelectedAddOns(withHotpotSoups(selectedAddOns, next));
  const toggleExtraSoup = (checked: boolean) => {
    const rest = selectedAddOns.filter((a) => a.id !== HOTPOT_EXTRA_SOUP_ID);
    setSelectedAddOns(checked ? [...rest, { id: HOTPOT_EXTRA_SOUP_ID, quantity: 1 }] : rest);
  };

  // Early setup access hours (提早入場佈置) — 0-3 hrs before start.
  const earlySetupQty = selectedAddOns.find((a) => a.id === 'early-setup')?.quantity || 0;
  const setEarlySetupQty = (qty: number) => {
    if (qty <= 0) {
      setSelectedAddOns(selectedAddOns.filter((a) => a.id !== 'early-setup'));
    } else {
      const capped = Math.min(qty, 3);
      const existing = selectedAddOns.find((a) => a.id === 'early-setup');
      if (existing) {
        setSelectedAddOns(selectedAddOns.map((a) => a.id === 'early-setup' ? { ...a, quantity: capped } : a));
      } else {
        setSelectedAddOns([...selectedAddOns, { id: 'early-setup', quantity: capped }]);
      }
    }
  };

  // ─── Shisha state helpers ───
  // Shisha customer model:
  //   • Pipes: 1 or 2 (max 2 simultaneous per venue)
  //   • Heads: ≥ pipes count. Each pipe needs at least 1 head to start;
  //     extra heads (heads - pipes) are pre-paid for mid-session swaps
  //     at $250 each.
  //   • Each head has its own flavor.
  //   • Optional flat staff-setup fee (+$180).
  // We persist `quantity = heads` on the addOns entry (so existing display
  // surfaces keep working with their ×N suffix) and `options.pipes` on
  // top of that.
  const shishaCatalogEntry = addOns.find((a) => a.id === 'shisha');
  const shishaEntry = selectedAddOns.find((a) => a.id === 'shisha');
  const shishaHeads = shishaEntry?.quantity || 0;
  const shishaPipes = shishaEntry?.options?.pipes || (shishaHeads > 0 ? Math.min(SHISHA_MAX_PIPES, shishaHeads) : 0);
  const shishaFlavors = shishaEntry?.options?.flavors || [];
  const shishaStaffSetup = !!shishaEntry?.options?.staffSetup;
  const shishaStaffSetupTime = shishaEntry?.options?.staffSetupTime || '';

  function writeShisha(next: { pipes: number; heads: number; flavors: string[]; staffSetup: boolean; staffSetupTime?: string }) {
    if (next.heads === 0) {
      setSelectedAddOns(selectedAddOns.filter((a) => a.id !== 'shisha'));
      return;
    }
    const updated = {
      id: 'shisha',
      quantity: next.heads,
      options: {
        pipes: next.pipes,
        flavors: next.flavors,
        staffSetup: next.staffSetup,
        // Drop the time when staff-setup is unchecked so we don't
        // keep stale data on the booking.
        ...(next.staffSetup && next.staffSetupTime ? { staffSetupTime: next.staffSetupTime } : {}),
      },
    };
    if (shishaEntry) {
      setSelectedAddOns(selectedAddOns.map((a) => a.id === 'shisha' ? updated : a));
    } else {
      setSelectedAddOns([...selectedAddOns, updated]);
    }
  }

  function setShishaPipes(nextPipes: number) {
    const pipes = Math.max(1, Math.min(SHISHA_MAX_PIPES, Math.floor(nextPipes)));
    // Heads must always be ≥ pipes. If user picks 2 pipes but had only 1
    // head, bump heads up. Otherwise keep existing heads.
    const heads = Math.max(pipes, shishaHeads);
    const prevFlavors = shishaFlavors;
    const flavors = Array.from({ length: heads }, (_, i) => prevFlavors[i] || 'A');
    writeShisha({ pipes, heads, flavors, staffSetup: shishaStaffSetup, staffSetupTime: shishaStaffSetupTime });
  }

  function setShishaHeads(nextHeads: number) {
    const heads = Math.max(0, Math.min(10, Math.floor(nextHeads)));
    if (heads === 0) {
      writeShisha({ pipes: 0, heads: 0, flavors: [], staffSetup: false });
      return;
    }
    // Floor pipes to current selection (or 1 for first add); ceil to heads
    // when heads is being lowered below current pipes count.
    const pipes = Math.max(1, Math.min(heads, shishaPipes || 1));
    const flavors = Array.from({ length: heads }, (_, i) => shishaFlavors[i] || 'A');
    writeShisha({ pipes, heads, flavors, staffSetup: shishaStaffSetup, staffSetupTime: shishaStaffSetupTime });
  }

  function setShishaFlavor(idx: number, flavorId: string) {
    if (!shishaEntry) return;
    const flavors = [...shishaFlavors];
    flavors[idx] = flavorId;
    writeShisha({ pipes: shishaPipes, heads: shishaHeads, flavors, staffSetup: shishaStaffSetup, staffSetupTime: shishaStaffSetupTime });
  }

  function toggleShishaStaffSetup() {
    if (!shishaEntry) return;
    writeShisha({ pipes: shishaPipes, heads: shishaHeads, flavors: shishaFlavors, staffSetup: !shishaStaffSetup, staffSetupTime: shishaStaffSetupTime });
  }

  function setShishaStaffSetupTime(time: string) {
    if (!shishaEntry) return;
    writeShisha({ pipes: shishaPipes, heads: shishaHeads, flavors: shishaFlavors, staffSetup: shishaStaffSetup, staffSetupTime: time });
  }

  // Load blocked slots for the selected date so the time-picker can
  // hide already-booked windows + the 1hr cleaning buffer after them.
  // Pulls every venue sharing this physical space (sw-a/-b/-ab) so a
  // sw-a booking also blocks sw-ab and vice versa. Without this the
  // dropdown showed every quarter-hour as available — #IXSLT0Aw was
  // able to book 16:00-21:00 on 7/4 even though #mjtp9UKB's cleaning
  // buffer 16:00-17:00 was already in Firestore.
  const [blockedSlotsForDate, setBlockedSlotsForDate] = useState<BlockedSlot[]>([]);
  useEffect(() => {
    if (!selectedDate || !venue) {
      setBlockedSlotsForDate([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const sharedIds = await loadAllVenues()
          .then((all) => conflictIdsFor(venue.id, all))
          .catch(() => venuesSharingSpace(venue.id));
        const lists = await Promise.all(
          sharedIds.map((vid) => getBlockedSlots(vid, selectedDate)),
        );
        if (!cancelled) setBlockedSlotsForDate(lists.flat());
      } catch {
        if (!cancelled) setBlockedSlotsForDate([]);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedDate, venue]);

  // Start-time options: 08:00 → 23:45 in 15-minute increments. Operations
  // open daily at 08:00; customers can pick any quarter-hour after.
  // Filtered to exclude times that would overlap any existing booking
  // OR cleaning-buffer slot at this venue (or its shared-space
  // siblings) — uses min-duration + 1hr cleaning buffer of OWN
  // booking as the minimum free window required.
  const startTimeOptions = useMemo(() => {
    const toMin = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return h * 60 + (m || 0);
    };
    const out: string[] = [];
    for (let m = 8 * 60; m <= 23 * 60 + 45; m += 15) {
      const h = Math.floor(m / 60);
      const mm = m % 60;
      const tStr = `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      // Only the start time is filtered here; downstream hourOptions
      // narrows duration. Min available window for this start =
      // minHours×60 + 60min cleaning buffer this booking will create.
      const minWindowEnd = m + minHours * 60 + 60;
      const conflict = blockedSlotsForDate.some((s) => {
        if (s.date !== selectedDate) return false;
        const bStart = toMin(s.startTime);
        const bEnd = toMin(s.endTime);
        return m < bEnd && bStart < minWindowEnd;
      });
      if (!conflict) out.push(tStr);
    }
    return out;
  }, [blockedSlotsForDate, selectedDate, minHours]);

  // Duration options: whole hours from minHours up to 14h, filtered
  // to those that fit inside the next free window from startTime.
  // Each candidate hour h includes a 60-min cleaning buffer at the
  // end so a 4hr from 16:00 needs 16:00-21:00 free.
  const hourOptions = useMemo(() => {
    const toMin = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return h * 60 + (m || 0);
    };
    const startMin = toMin(startTime);
    const out: number[] = [];
    for (let h = Math.max(1, minHours); h <= 14; h++) {
      const windowEnd = startMin + h * 60 + 60;
      const conflict = blockedSlotsForDate.some((s) => {
        if (s.date !== selectedDate) return false;
        const bStart = toMin(s.startTime);
        const bEnd = toMin(s.endTime);
        return startMin < bEnd && bStart < windowEnd;
      });
      if (!conflict) out.push(h);
    }
    return out;
  }, [minHours, startTime, blockedSlotsForDate, selectedDate]);

  // Keep `hours` ≥ minHours whenever the day-of-week / venue floor changes.
  useEffect(() => {
    setHours((h) => Math.max(h, minHours));
  }, [minHours]);

  // Filter add-ons based on venue
  const visibleAddOns = allAddOns().filter((a) => {
    if (a.id === 'shisha') return false;
    // Catering renders its own card via CateringPickerModal — skip
    // it in the generic add-on grid so we don't get a useless
    // checkbox row alongside.
    if (a.id === 'catering') return false;
    // Hide BBQ packages for venues without BBQ (incl. the new BBQ
    // helper chef — chef is only useful where BBQ is allowed).
    // (addOnAvailableAt: staff settings from 附加服務管理 — switched off or
    // limited to other branches — then the built-in venue rules.)
    return addOnAvailableAt(a.id, venue);
  });

  // ── 美食到會 state ──
  const [cateringModalOpen, setCateringModalOpen] = useState(false);
  const cateringAddOn = selectedAddOns.find((a) => a.id === 'catering');
  const cateringSelection = cateringAddOn?.options as Partial<CateringSelection> | undefined;
  const cateringTotal = cateringSelection ? calcCateringTotal(cateringSelection, undefined, selectedDate) : 0;

  // BBQ helper validation — Heidi 2026-06-22 rules:
  //   - Minimum booking length 5 hours
  //   - Minimum 7 days advance notice
  // When violated the customer can't proceed and sees the relevant
  // hint below the add-on toggle.
  const bbqHelperQty = selectedAddOns.find((a) => a.id === 'bbq-helper')?.quantity || 0;
  const bbqHelperHoursOK = bbqHelperQty === 0 || hours >= 5;
  const bbqHelperLeadTimeOK = (() => {
    if (bbqHelperQty === 0 || !selectedDate) return true;
    const bookingMs = new Date(`${selectedDate}T00:00:00+08:00`).getTime();
    const sevenDaysFromNow = Date.now() + 7 * 24 * 60 * 60 * 1000;
    return bookingMs >= sevenDaysFromNow;
  })();

  // Shisha staff-setup time is required when the setup checkbox is on.
  const shishaSetupTimeOK = !shishaStaffSetup || !!shishaStaffSetupTime;

  // Can proceed check
  const canProceed = selectedDate && hours >= minHours && adultEquiv >= minGuests && agreedToTerms && whatsappReady && !lastMinuteBlocker && bbqHelperHoursOK && bbqHelperLeadTimeOK && shishaSetupTimeOK && hotpotSoupOK && !splitBlocked;

  return (
    <div className="pt-28 pb-20 relative overflow-hidden">
      {/* Decorative orbs */}
      <div className="orb orb-pink animate-float-slow" style={{ width: 280, height: 280, top: '-60px', right: '-60px', opacity: 0.4 }} />
      <div className="orb orb-lavender animate-float-medium" style={{ width: 220, height: 220, top: '40%', left: '-60px', opacity: 0.35 }} />

      <div className="max-content mx-auto px-6 md:px-12 lg:px-20 relative z-10">
        {/* Back */}
        <div className="py-6">
          <Link
            href={`/branches/${venue.slug}`}
            className="inline-flex items-center gap-2 text-sm text-ink-soft hover:text-pink transition-colors"
          >
            <ArrowLeft size={16} />
            {venue.name[locale]}
          </Link>
        </div>

        <div className="mb-10">
          <span className="chip mb-3">
            <Calendar size={12} className="text-pink" />
            {t('title')}
          </span>
          <h1 className="text-heading font-display">
            <SplitHeading text={venue.name[locale]} accentClassName="text-gradient-pink" />
          </h1>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left: Booking Form */}
          <div className="lg:col-span-2 space-y-8">
            {/* Date Selection */}
            <div className="glass-card p-7 md:p-8">
              <h2 className="text-xl font-bold mb-6 flex items-center gap-2">
                <Calendar size={20} className="text-accent" />
                {t('selectDate')}
              </h2>
              <HolidayDatePicker
                peakVenueId={venue.id}
                value={selectedDate}
                onChange={setSelectedDate}
                minDate={minDate}
                locale={locale}
              />
              {selectedDate && (
                <div className="mt-3 text-sm space-y-1">
                  <p className="text-pink font-medium">
                    {isWeekend
                      ? (locale === 'zh' ? '🌟 高峰日收費（星期五/六/公眾假期及前夕）' : '🌟 Peak rate (Fri / Sat / Public Holiday & Eve)')
                      : (locale === 'zh' ? '平日收費（星期日至四）' : 'Weekday rate (Sun - Thu)')}
                  </p>
                  {peakReason === 'holiday' && (() => {
                    const h = getHoliday(selectedDate);
                    return h ? (
                      <p className="text-xs text-rose-600 font-medium">
                        {locale === 'zh' ? `📅 公眾假期：${h.name.zh}` : `📅 Public Holiday: ${h.name.en}`}
                      </p>
                    ) : null;
                  })()}
                  {peakReason === 'holiday-eve' && (() => {
                    const next = new Date(`${selectedDate}T00:00:00`);
                    next.setDate(next.getDate() + 1);
                    const nextStr = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
                    const h = getHoliday(nextStr);
                    return h ? (
                      <p className="text-xs text-rose-600 font-medium">
                        {locale === 'zh' ? `🎉 假期前夕：明日為${h.name.zh}` : `🎉 Holiday Eve: Tomorrow is ${h.name.en}`}
                      </p>
                    ) : null;
                  })()}
                  <p className="text-ink-soft">
                    {locale === 'zh' ? `最少預訂 ${minHours} 小時，最少 ${minGuests} 人` : `Min. ${minHours} hours, min. ${minGuests} guests`}
                  </p>
                  {splitBlocked && (
                    <div className="mt-2 rounded-xl border-2 border-sky-300 bg-sky-50 px-4 py-3">
                      <p className="text-sm font-bold text-sky-700">
                        🔒 {locale === 'zh'
                          ? `呢日上環只接受全層 A+B 預訂 — 想喺 ${selectedDate} 開派對，請預訂「上環海景旗艦店 - 全層 A+B」`
                          : `On this date Sheung Wan only accepts full-floor A+B bookings — please book the A+B venue for ${selectedDate}.`}
                      </p>
                    </div>
                  )}
                  {peakRule && (
                    <div className="mt-2 rounded-xl border-2 border-rose-300 bg-rose-50 px-4 py-3">
                      <p className="text-sm font-bold text-rose-700">
                        🎉 {peakCfg?.note || (locale === 'zh' ? '特別日子' : 'Special day')}
                        {peakRule.surchargePerHead
                          ? (locale === 'zh'
                            ? ` — 呢日每位需加 $${peakRule.surchargePerHead} 節日附加費`
                            : ` — +$${peakRule.surchargePerHead}/person holiday surcharge applies`)
                          : ''}
                      </p>
                      {peakRule.forceWeekendRate && !calendarWeekend && (
                        <p className="text-xs text-rose-600 mt-0.5">
                          {locale === 'zh'
                            ? `⭐ 呢日以週末/假日價計費（$${venue.pricing.weekend.perHead}/位/小時）`
                            : `⭐ Weekend rate applies on this date ($${venue.pricing.weekend.perHead}/head/hr)`}
                        </p>
                      )}
                      {(peakRule.minHeadcount || peakRule.minHours) && (
                        <p className="text-xs text-rose-600 mt-0.5">
                          {locale === 'zh'
                            ? `此日子要求：最少 ${minGuests} 人、最少 ${minHours} 小時`
                            : `This date requires min. ${minGuests} guests / ${minHours} hours`}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Time Selection */}
            <div className="glass-card p-7 md:p-8">
              <h2 className="text-xl font-bold mb-6 flex items-center gap-2">
                <Clock size={20} className="text-accent" />
                {t('selectTime')}
              </h2>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-sm text-muted mb-2 block">{t('startTime')}</label>
                  <select
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    className="w-full px-4 py-3 rounded-xl border border-charcoal/10 focus:outline-none focus:border-accent"
                  >
                    {startTimeOptions.map((time) => (
                      <option key={time} value={time}>{time}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-sm text-muted mb-2 block">
                    {locale === 'zh' ? '預訂時數' : 'Duration'}
                  </label>
                  <select
                    value={hours}
                    onChange={(e) => setHours(parseInt(e.target.value, 10))}
                    className="w-full px-4 py-3 rounded-xl border border-charcoal/10 focus:outline-none focus:border-accent"
                  >
                    {hourOptions.map((h) => (
                      <option key={h} value={h}>
                        {locale === 'zh' ? `${h} 小時` : `${h} hour${h > 1 ? 's' : ''}`}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Always-on session summary so customer sees the computed
                  end time and total length immediately. */}
              <div className={`mt-4 p-4 rounded-xl flex items-start gap-3 ${isOvernight ? 'bg-blue-50' : 'bg-pink/5 border border-pink/15'}`}>
                <Info size={18} className={`${isOvernight ? 'text-blue-500' : 'text-pink'} flex-shrink-0 mt-0.5`} />
                <p className={`text-sm ${isOvernight ? 'text-blue-700' : 'text-ink'}`}>
                  {isOvernight && endDate
                    ? (locale === 'zh'
                        ? `此預訂跨越凌晨：${selectedDate} ${startTime} → ${endDate} ${endTime}，共 ${hours} 小時`
                        : `Overnight booking: ${selectedDate} ${startTime} → ${endDate} ${endTime} · ${hours} hours`)
                    : (locale === 'zh'
                        ? `活動時段：${startTime} – ${endTime}（${hours} 小時）`
                        : `Session: ${startTime} – ${endTime} (${hours} hours)`)}
                </p>
              </div>

              {hours < minHours && (
                <div className="mt-4 p-4 bg-red-50 rounded-xl flex items-start gap-3">
                  <AlertCircle size={18} className="text-red-500 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-red-600">
                    {locale === 'zh'
                      ? `最低預訂時數為 ${minHours} 小時`
                      : `Minimum booking is ${minHours} hours`}
                  </p>
                </div>
              )}

            </div>

            {/* Guest Count — adults + children split */}
            <div className="glass-card p-7 md:p-8">
              <h2 className="text-xl font-bold mb-4 flex items-center gap-2">
                <Users size={20} className="text-accent" />
                {locale === 'zh' ? '預約人數' : 'Number of Guests'}
              </h2>

              {/* Adult stepper */}
              <div className="flex items-center justify-between mb-4">
                <div>
                  <p className="font-semibold">{locale === 'zh' ? '成人' : 'Adults'}</p>
                  <p className="text-xs text-muted">{locale === 'zh' ? '10 歲或以上' : 'Age 10+'}</p>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => {
                      // Floor the adult count so adult-equiv stays ≥ minGuests.
                      const floor = Math.max(0, Math.ceil(minGuests - 0.5 * childCount));
                      setAdultCount(Math.max(floor, adultCount - 1));
                    }}
                    disabled={adultCount <= Math.max(0, Math.ceil(minGuests - 0.5 * childCount))}
                    className="w-10 h-10 rounded-xl border border-charcoal/10 flex items-center justify-center hover:bg-cream transition-colors disabled:opacity-30"
                  >
                    <Minus size={16} />
                  </button>
                  <span className="text-2xl font-bold w-12 text-center">{adultCount}</span>
                  <button
                    onClick={() => setAdultCount(adultCount + 1)}
                    className="w-10 h-10 rounded-xl border border-charcoal/10 flex items-center justify-center hover:bg-cream transition-colors"
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>

              {/* Child stepper */}
              <div className="flex items-center justify-between border-t border-white/40 pt-4">
                <div>
                  <p className="font-semibold">{locale === 'zh' ? '小童' : 'Children'}</p>
                  <p className="text-xs text-muted">
                    {locale === 'zh' ? '1-9 歲（半價：場租／燒烤／火鍋／飲品）' : 'Age 1–9 (half-price: rental / BBQ / hotpot / drinks)'}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => setChildCount(Math.max(0, childCount - 1))}
                    disabled={childCount <= 0}
                    className="w-10 h-10 rounded-xl border border-charcoal/10 flex items-center justify-center hover:bg-cream transition-colors disabled:opacity-30"
                  >
                    <Minus size={16} />
                  </button>
                  <span className="text-2xl font-bold w-12 text-center">{childCount}</span>
                  <button
                    onClick={() => setChildCount(childCount + 1)}
                    className="w-10 h-10 rounded-xl border border-charcoal/10 flex items-center justify-center hover:bg-cream transition-colors"
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>

              {/* Summary line */}
              <div className="mt-4 p-3 rounded-xl bg-cream/40 text-sm space-y-1">
                <div className="flex justify-between">
                  <span className="text-ink-soft">{locale === 'zh' ? '總人數' : 'Total guests'}</span>
                  <span className="font-semibold">{guestCount} {locale === 'zh' ? '人' : 'pax'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-soft">
                    {locale === 'zh' ? '計價人數（小童 ½）' : 'Charged equivalent (kids ½)'}
                  </span>
                  <span className={`font-semibold ${adultEquiv < minGuests ? 'text-rose-600' : ''}`}>
                    {adultEquiv} {locale === 'zh' ? `／ 最少 ${minGuests}` : `/ min ${minGuests}`}
                  </span>
                </div>
              </div>
              {adultEquiv < minGuests && (
                <p className="mt-2 text-xs text-rose-600 flex items-start gap-1">
                  <AlertCircle size={12} className="mt-0.5 shrink-0" />
                  {locale === 'zh'
                    ? `未達最低消費。需要 ${minGuests} 人計價（成人 + 小童 × 0.5）。`
                    : `Below minimum charge. Need ${minGuests} adult-equivalent (adults + children × 0.5).`}
                </p>
              )}
            </div>

            {/* Add-ons */}
            <div className={`glass-card p-7 md:p-8 ${tooSoonForExtras ? 'pointer-events-none opacity-60' : ''}`}>
              <h2 className="text-xl font-bold mb-6">{t('addOns')}</h2>

              {/* 2-day advance notice */}
              {tooSoonForExtras && selectedDate && (
                <div className="mb-5 p-4 rounded-2xl bg-rose-100/80 border border-rose-200 text-sm text-rose-700 pointer-events-auto">
                  <p className="font-semibold mb-1">
                    {locale === 'zh'
                      ? `⏰ 加購服務需活動日 2 日前預訂`
                      : '⏰ Add-on services require 2-day advance booking'}
                  </p>
                  <p className="text-xs leading-relaxed">
                    {locale === 'zh'
                      ? `BBQ 套餐／Shisha 等加購均需於活動日期前最少 2 日訂購（火鍋套餐須最少 ${HOTPOT_MIN_ADVANCE_DAYS} 日前）。揀返一個 ${new Date(Date.now() + 2 * 86400000).toISOString().split('T')[0]} 之後嘅日期就可以加購。`
                      : `BBQ packages and shisha must be ordered at least 2 days in advance (hotpot packages at least ${HOTPOT_MIN_ADVANCE_DAYS} days). Choose a date on or after ${new Date(Date.now() + 2 * 86400000).toISOString().split('T')[0]} to enable add-ons.`}
                  </p>
                </div>
              )}

              <div className="space-y-4">
                {/* BBQ Standard Package */}
                {visibleAddOns.some((a) => a.id === 'bbq-standard') && (() => {
                  const isSelected = selectedAddOns.some((a) => a.id === 'bbq-standard');
                  const isExpanded = expandedMenu === 'bbq-standard';
                  const price = addOnUnitPrice('bbq-standard', venue);
                  return (
                    <div className={`rounded-2xl border transition-all ${isSelected ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                      <div className="flex items-center justify-between p-5">
                        <div className="flex-1" onClick={() => toggleAddOn('bbq-standard')} role="button">
                          <p className="font-semibold">{locale === 'zh' ? 'BBQ 標準套餐（肉類及丸）' : 'BBQ Standard (Meat & Balls)'}</p>
                          <p className="text-sm text-muted mt-1">{locale === 'zh' ? `每位 +$${price}` : `$${price}/pax`}</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <button onClick={() => setExpandedMenu(isExpanded ? null : 'bbq-standard')} className="text-xs text-accent hover:underline">
                            {isExpanded ? (locale === 'zh' ? '收起菜單' : 'Hide Menu') : (locale === 'zh' ? '查看菜單' : 'View Menu')}
                          </button>
                          <div onClick={() => toggleAddOn('bbq-standard')} role="button" className={`w-6 h-6 rounded-full border-2 flex items-center justify-center cursor-pointer ${isSelected ? 'border-accent bg-accent' : 'border-charcoal/20'}`}>
                            {isSelected && <Check size={14} className="text-white" />}
                          </div>
                        </div>
                      </div>
                      {isExpanded && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} className="px-5 pb-5 border-t border-charcoal/5">
                          <div className="pt-4 grid grid-cols-2 gap-x-4 gap-y-1">
                            {addOnMenu('bbq-standard')![locale].map((item, i) => (
                              <p key={i} className="text-sm text-charcoal/70">• {item}</p>
                            ))}
                          </div>
                          <div className="mt-4 space-y-1">
                            {addOnMenu('bbq-standard')!.notes[locale].map((note, i) => (
                              <p key={i} className="text-[11px] text-muted">《{note}》</p>
                            ))}
                          </div>
                        </motion.div>
                      )}
                    </div>
                  );
                })()}

                {/* BBQ Premium Package */}
                {visibleAddOns.some((a) => a.id === 'bbq-premium') && (() => {
                  const isSelected = selectedAddOns.some((a) => a.id === 'bbq-premium');
                  const isExpanded = expandedMenu === 'bbq-premium';
                  return (
                    <div className={`rounded-2xl border transition-all ${isSelected ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                      <div className="flex items-center justify-between p-5">
                        <div className="flex-1" onClick={() => toggleAddOn('bbq-premium')} role="button">
                          <p className="font-semibold">{locale === 'zh' ? 'BBQ 豪華套餐（海鮮、肉類、丸及蔬菜）' : 'BBQ Premium (Seafood, Meat & Veggies)'}</p>
                          <p className="text-sm text-muted mt-1">{locale === 'zh' ? `統一每位 +$${addOnUnitPrice('bbq-premium', venue)}` : `$${addOnUnitPrice('bbq-premium', venue)}/pax`}</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <button onClick={() => setExpandedMenu(isExpanded ? null : 'bbq-premium')} className="text-xs text-accent hover:underline">
                            {isExpanded ? (locale === 'zh' ? '收起菜單' : 'Hide Menu') : (locale === 'zh' ? '查看菜單' : 'View Menu')}
                          </button>
                          <div onClick={() => toggleAddOn('bbq-premium')} role="button" className={`w-6 h-6 rounded-full border-2 flex items-center justify-center cursor-pointer ${isSelected ? 'border-accent bg-accent' : 'border-charcoal/20'}`}>
                            {isSelected && <Check size={14} className="text-white" />}
                          </div>
                        </div>
                      </div>
                      {isExpanded && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} className="px-5 pb-5 border-t border-charcoal/5">
                          <div className="pt-4 grid grid-cols-2 gap-x-4 gap-y-1">
                            {addOnMenu('bbq-premium')![locale].map((item, i) => (
                              <p key={i} className="text-sm text-charcoal/70">• {item}</p>
                            ))}
                          </div>
                          <div className="mt-4 space-y-1">
                            {addOnMenu('bbq-premium')!.notes[locale].map((note, i) => (
                              <p key={i} className="text-[11px] text-muted">《{note}》</p>
                            ))}
                          </div>
                        </motion.div>
                      )}
                    </div>
                  );
                })()}

                {/* Hotpot packages — offered at EVERY venue. A package needs a
                 *  soup-base choice before the customer can continue (rules
                 *  in lib/hotpot.ts): under 15 charged guests (a child counts
                 *  ½) = one of the three soups, +$108 for an extra one; 15 or
                 *  more = two included, and the two may be the same soup.
                 *  Needs 3 days' notice — a closer date locks the cards. */}
                {HOTPOT_PACKAGE_CARDS.filter((c) => addOnAvailableAt(c.id, venue)).map((c) => {
                  // Price and menu as set in 附加服務管理 (else the built-in ones).
                  const card = { ...c, price: addOnUnitPrice(c.id, venue), menu: addOnMenu(c.id)! };
                  const isSelected = selectedAddOns.some((a) => a.id === card.id);
                  const isExpanded = expandedMenu === card.id;
                  const hotpotLocked = tooSoonForHotpot && !!selectedDate;
                  return (
                    <div key={card.id} className={`rounded-2xl border transition-all ${isSelected ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                      <div className="flex items-center justify-between p-5">
                        <div className={`flex-1 ${hotpotLocked ? 'opacity-50' : ''}`} onClick={() => toggleHotpotPackage(card.id)} role="button" aria-disabled={hotpotLocked}>
                          <p className="font-semibold">{card.title[locale]}</p>
                          <p className="text-sm text-muted mt-1">{locale === 'zh' ? `每位 +$${card.price}（須最少三日前預訂）` : `$${card.price}/pax (min. 3 days advance)`}</p>
                          {hotpotLocked && (
                            <p className="text-xs text-rose-600 mt-1.5">
                              {locale === 'zh'
                                ? `⏰ 火鍋套餐須於活動日期最少 ${HOTPOT_MIN_ADVANCE_DAYS} 日前預訂，呢個日期已經訂唔到。`
                                : `⏰ Hotpot must be ordered at least ${HOTPOT_MIN_ADVANCE_DAYS} days before the event — not available for this date.`}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          <button onClick={() => setExpandedMenu(isExpanded ? null : card.id)} className="text-xs text-accent hover:underline">
                            {isExpanded ? (locale === 'zh' ? '收起菜單' : 'Hide') : (locale === 'zh' ? '查看菜單' : 'Menu')}
                          </button>
                          <div onClick={() => toggleHotpotPackage(card.id)} role="button" aria-disabled={hotpotLocked} className={`w-6 h-6 rounded-full border-2 flex items-center justify-center ${hotpotLocked ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'} ${isSelected ? 'border-accent bg-accent' : 'border-charcoal/20'}`}>
                            {isSelected && <Check size={14} className="text-white" />}
                          </div>
                        </div>
                      </div>
                      {isExpanded && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} className="px-5 pb-5 border-t border-charcoal/5">
                          <div className="pt-4 grid grid-cols-2 gap-x-4 gap-y-1">
                            {card.menu[locale].map((item, i) => (
                              <p key={i} className="text-sm text-charcoal/70">• {item}</p>
                            ))}
                          </div>
                          <div className="mt-4 space-y-1">
                            {card.menu.notes[locale].map((note, i) => (
                              <p key={i} className="text-[11px] text-muted">《{note}》</p>
                            ))}
                          </div>
                        </motion.div>
                      )}
                      {/* Soup Base Selection — required */}
                      {isSelected && (
                        <div className="px-5 pb-5 border-t border-charcoal/5">
                          <p className="text-sm font-semibold pt-4 mb-1">
                            {locale === 'zh' ? '選擇湯底' : 'Select Soup Base'}
                            <span className="text-red-500 ml-1">*</span>
                          </p>
                          <p className="text-xs text-muted mb-3">
                            {hotpotTwoIncluded
                              ? (locale === 'zh'
                                ? `計價人數 ${HOTPOT_TWO_SOUP_MIN_EQUIV} 位或以上：套餐已包兩個湯底，請揀兩個（可以揀兩個一樣）`
                                : `${HOTPOT_TWO_SOUP_MIN_EQUIV}+ charged guests: two soup bases are included — pick two (they can be the same)`)
                              : hasExtraSoup
                                ? (locale === 'zh'
                                  ? '已加購額外湯底：請揀兩個湯底（可以揀兩個一樣）'
                                  : 'Extra soup base added: pick two soup bases (they can be the same)')
                                : (locale === 'zh'
                                  ? `計價人數 ${HOTPOT_TWO_SOUP_MIN_EQUIV} 位以下（小童計 ½，你而家係 ${adultEquiv} 位）：湯底三選一。想要多一個湯底可以加購，每個 +$${addOnUnitPrice(HOTPOT_EXTRA_SOUP_ID, venue)}`
                                  : `Under ${HOTPOT_TWO_SOUP_MIN_EQUIV} charged guests (kids count ½ — you have ${adultEquiv}): choose one of three. An extra soup base is +$${addOnUnitPrice(HOTPOT_EXTRA_SOUP_ID, venue)} each`)}
                          </p>
                          <HotpotSoupPicker
                            slots={hotpotSlots}
                            value={hotpotSoupPicks}
                            onChange={setHotpotSoups}
                            locale={locale}
                          />
                          {!hotpotTwoIncluded && (
                            <label className="flex items-center gap-2 mt-3 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={hasExtraSoup}
                                onChange={(e) => toggleExtraSoup(e.target.checked)}
                                className="w-4 h-4 accent-accent"
                              />
                              <span className="text-sm">
                                {locale === 'zh'
                                  ? `加購額外湯底 (+$${addOnUnitPrice(HOTPOT_EXTRA_SOUP_ID, venue)})`
                                  : `Add extra soup base (+$${addOnUnitPrice(HOTPOT_EXTRA_SOUP_ID, venue)})`}
                              </span>
                            </label>
                          )}
                          {!hotpotSoupOK && (
                            <p className="mt-3 text-xs text-rose-600 flex items-start gap-1">
                              <AlertCircle size={12} className="mt-0.5 shrink-0" />
                              {locale === 'zh'
                                ? (hotpotSlots > 1 ? `請揀齊 ${hotpotSlots} 個湯底先可以繼續預訂` : '請揀湯底先可以繼續預訂')
                                : (hotpotSlots > 1 ? `Please pick all ${hotpotSlots} soup bases to continue` : 'Please pick a soup base to continue')}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* BYO Food */}
                {!(venue.bbqAvailable === false || (venue.bbqAvailable === undefined && noBBQVenues.includes(venue.id))) && (
                  <div className={`p-5 rounded-2xl border transition-all ${
                    hasBYOFood ? 'border-accent bg-accent/5' : 'border-charcoal/5'
                  }`}>
                    <label className="flex items-center justify-between cursor-pointer">
                      <div>
                        <p className="font-semibold">{t('byoFood')}</p>
                        <p className="text-sm text-muted mt-1">{t('byoFoodNote')}</p>
                      </div>
                      <input
                        type="checkbox"
                        checked={hasBYOFood}
                        onChange={(e) => handleBYOFood(e.target.checked)}
                        className="w-5 h-5 accent-accent"
                      />
                    </label>

                    {/* Forced BBQ Grill Rental */}
                    {hasBYOFood && !selectedAddOns.some((a) => a.id === 'bbq-standard' || a.id === 'bbq-premium') && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        className="mt-4 pt-4 border-t border-charcoal/5"
                      >
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-sm font-semibold">
                              {locale === 'zh' ? 'BBQ 爐租用' : 'BBQ Grill Rental'} — HK$500/{locale === 'zh' ? '個' : 'unit'}
                            </p>
                            <p className="text-xs text-muted">{locale === 'zh' ? '最多 2 個' : 'Max 2 units'}</p>
                          </div>
                          <div className="flex items-center gap-3">
                            <button
                              onClick={() => setGrillQuantity(grillQuantity - 1)}
                              disabled={grillQuantity <= 1}
                              className="w-8 h-8 rounded-lg border border-charcoal/10 flex items-center justify-center disabled:opacity-30"
                            >
                              <Minus size={14} />
                            </button>
                            <span className="font-bold w-6 text-center">{grillQuantity}</span>
                            <button
                              onClick={() => setGrillQuantity(grillQuantity + 1)}
                              disabled={grillQuantity >= 2}
                              className="w-8 h-8 rounded-lg border border-charcoal/10 flex items-center justify-center disabled:opacity-30"
                            >
                              <Plus size={14} />
                            </button>
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </div>
                )}

                {/* BBQ Helper Chef — 代燒員. \$300/hr × N × booking
                 *  hours. Hidden at noBBQ venues (灣仔). Quantity 0-6.
                 *  Min 5hr + ≥ 7 days advance enforced; violations show
                 *  a red hint that blocks Proceed via canProceed. */}
                {addOnAvailableAt('bbq-helper', venue) && (
                  <div className={`p-5 rounded-2xl border transition-all ${
                    bbqHelperQty > 0 ? 'border-pink bg-pink/5' : 'border-charcoal/5'
                  }`}>
                    <div className="flex items-center justify-between">
                      <div className="flex-1">
                        <p className="font-semibold">{locale === 'zh' ? '代燒員' : 'BBQ Helper Chef'}</p>
                        <p className="text-sm text-muted mt-1">
                          {locale === 'zh'
                            ? `每位 $${addOnUnitPrice('bbq-helper', venue)}/小時 × 訂場時數；最少訂 5 小時、需提前最少 7 日`
                            : `$${addOnUnitPrice('bbq-helper', venue)}/hr per chef × booked hours; min 5-hr booking, ≥ 7 days advance`}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            const next = Math.max(0, bbqHelperQty - 1);
                            if (next === 0) {
                              setSelectedAddOns(selectedAddOns.filter((a) => a.id !== 'bbq-helper'));
                            } else {
                              setSelectedAddOns(selectedAddOns.map((a) => a.id === 'bbq-helper' ? { ...a, quantity: next } : a));
                            }
                          }}
                          disabled={bbqHelperQty <= 0}
                          className="w-8 h-8 rounded-lg border border-charcoal/10 flex items-center justify-center disabled:opacity-30"
                        >
                          <Minus size={14} />
                        </button>
                        <span className="font-bold w-6 text-center">{bbqHelperQty}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next = Math.min(6, bbqHelperQty + 1);
                            if (bbqHelperQty === 0) {
                              setSelectedAddOns([...selectedAddOns, { id: 'bbq-helper', quantity: next }]);
                            } else {
                              setSelectedAddOns(selectedAddOns.map((a) => a.id === 'bbq-helper' ? { ...a, quantity: next } : a));
                            }
                          }}
                          disabled={bbqHelperQty >= 6}
                          className="w-8 h-8 rounded-lg border border-charcoal/10 flex items-center justify-center disabled:opacity-30"
                        >
                          <Plus size={14} />
                        </button>
                      </div>
                    </div>
                    {bbqHelperQty > 0 && (
                      <div className="mt-3 pt-3 border-t border-charcoal/5 space-y-2">
                        <div className="flex items-center justify-between text-sm">
                          <span className="text-ink-soft">
                            {locale === 'zh' ? '小計' : 'Subtotal'}
                          </span>
                          <span className="font-bold text-ink">
                            HK${(300 * bbqHelperQty * Math.max(1, hours)).toLocaleString()}
                          </span>
                        </div>
                        {!bbqHelperHoursOK && (
                          <p className="text-xs text-rose-600 leading-relaxed">
                            ⚠️ {locale === 'zh'
                              ? `代燒員最少訂 5 小時（你而家揀咗 ${hours} 小時）。請延長訂場時數或取消代燒員。`
                              : `BBQ helper chef requires ≥ 5 hours (currently ${hours}). Extend duration or remove the chef.`}
                          </p>
                        )}
                        {!bbqHelperLeadTimeOK && (
                          <p className="text-xs text-rose-600 leading-relaxed">
                            ⚠️ {locale === 'zh'
                              ? '代燒員需提前最少 7 日預訂。請揀更遲嘅日子，或 WhatsApp 聯絡 CS 安排。'
                              : 'BBQ helper chef needs ≥ 7 days advance. Pick a later date or contact CS via WhatsApp.'}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* 美食到會 — opens CateringPickerModal. Available at
                 *  every venue. Shows summary when selection exists. */}
                <div className={`${addOnAvailableAt('catering', venue) ? '' : 'hidden '}p-5 rounded-2xl border transition-all ${
                  cateringAddOn ? 'border-pink bg-pink/5' : 'border-charcoal/5'
                }`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1">
                      <p className="font-semibold">{locale === 'zh' ? '美食到會服務' : 'Catering Service'}</p>
                      <p className="text-sm text-muted mt-1">
                        {locale === 'zh'
                          ? '60+ 款菜式自選；按人數套餐計價；需提前最少 2 日預訂'
                          : '60+ dishes, tier-priced by group size; reserve ≥ 2 days ahead'}
                      </p>
                      {cateringAddOn && cateringSelection?.tierId && (
                        <p className="text-xs text-pink font-semibold mt-2">
                          {locale === 'zh'
                            ? `已揀 ${(cateringSelection.dishCodes || []).length} 盤 · 套餐 ${cateringSelection.tierId} · 小計 HK$${cateringTotal.toLocaleString()}`
                            : `${(cateringSelection.dishCodes || []).length} portions · ${cateringSelection.tierId} · HK$${cateringTotal.toLocaleString()}`}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setCateringModalOpen(true)}
                      className={`shrink-0 px-3 py-2 rounded-pill text-xs font-bold transition-colors ${
                        cateringAddOn ? 'bg-pink text-white' : 'bg-pink/10 text-pink hover:bg-pink/20'
                      }`}
                    >
                      {cateringAddOn
                        ? (locale === 'zh' ? '編輯選擇' : 'Edit')
                        : (locale === 'zh' ? '揀餐單' : 'Pick menu')}
                    </button>
                  </div>
                </div>

                {/* Drinks */}
                {visibleAddOns
                  .filter((a) => a.id === 'drinks')
                  .map((addOn) => {
                    const isSelected = selectedAddOns.some((a) => a.id === addOn.id);
                    return (
                      <button
                        key={addOn.id}
                        onClick={() => toggleAddOn(addOn.id)}
                        className={`w-full flex items-center justify-between p-5 rounded-2xl border transition-all text-left ${
                          isSelected
                            ? 'border-accent bg-accent/5'
                            : 'border-charcoal/5 hover:border-charcoal/20'
                        }`}
                      >
                        <div>
                          <p className="font-semibold">{addOn.name[locale]}</p>
                          <p className="text-sm text-muted mt-1">{addOn.description?.[locale]}</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="font-bold">+HK${addOnUnitPrice(addOn.id, venue)}/{locale === 'zh' ? '位' : 'pax'}</span>
                          <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center ${
                            isSelected ? 'border-accent bg-accent' : 'border-charcoal/20'
                          }`}>
                            {isSelected && <Check size={14} className="text-white" />}
                          </div>
                        </div>
                      </button>
                    );
                  })}

                {/* 附加服務管理 custom add-ons — per person / per item / flat */}
                {visibleAddOns.filter((a) => isCustomAddOnId(a.id)).map((addOn) => {
                  const entry = selectedAddOns.find((a) => a.id === addOn.id);
                  const qty = entry?.quantity || 0;
                  const price = addOnUnitPrice(addOn.id, venue);
                  const maxQty = addOn.maxQuantity ?? 20;
                  const setQty = (n: number) => {
                    const next = Math.max(0, Math.min(maxQty, n));
                    if (next === 0) setSelectedAddOns(selectedAddOns.filter((a) => a.id !== addOn.id));
                    else if (entry) setSelectedAddOns(selectedAddOns.map((a) => (a.id === addOn.id ? { ...a, quantity: next } : a)));
                    else setSelectedAddOns([...selectedAddOns, { id: addOn.id, quantity: next }]);
                  };
                  const unitLabel = addOn.unit === 'person'
                    ? (locale === 'zh' ? '/位' : '/pax')
                    : addOn.unit === 'item' ? (locale === 'zh' ? '/個' : ' each') : '';
                  if (addOn.unit === 'item') {
                    return (
                      <div key={addOn.id} className={`p-5 rounded-2xl border ${qty > 0 ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold">{addOn.name[locale]}</p>
                            {addOn.description?.[locale] && <p className="text-sm text-muted mt-1">{addOn.description[locale]}</p>}
                            <p className="text-sm font-bold mt-1">+HK${price}{unitLabel}</p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button type="button" onClick={() => setQty(qty - 1)} disabled={qty <= 0} className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center disabled:opacity-30">−</button>
                            <span className="w-8 text-center font-bold">{qty}</span>
                            <button type="button" onClick={() => setQty(qty + 1)} disabled={qty >= maxQty} className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center disabled:opacity-30">+</button>
                          </div>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <button
                      key={addOn.id}
                      type="button"
                      onClick={() => toggleAddOn(addOn.id)}
                      className={`w-full flex items-center justify-between p-5 rounded-2xl border transition-all text-left ${
                        qty > 0 ? 'border-accent bg-accent/5' : 'border-charcoal/5 hover:border-charcoal/20'
                      }`}
                    >
                      <div>
                        <p className="font-semibold">{addOn.name[locale]}</p>
                        {addOn.description?.[locale] && <p className="text-sm text-muted mt-1">{addOn.description[locale]}</p>}
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="font-bold">+HK${price}{unitLabel}</span>
                        <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center ${qty > 0 ? 'border-accent bg-accent' : 'border-charcoal/20'}`}>
                          {qty > 0 && <Check size={14} className="text-white" />}
                        </div>
                      </div>
                    </button>
                  );
                })}

                {/* TST free drinks note */}
                {(venue.drinksIncluded ?? freeDrinksVenues.includes(venue.id)) && (
                  <div className="p-4 bg-green-50 rounded-2xl flex items-start gap-3">
                    <Check size={18} className="text-green-500 flex-shrink-0 mt-0.5" />
                    <p className="text-sm text-green-700">
                      {locale === 'zh' ? '此場地已包無酒精飲品任飲' : 'This venue includes complimentary non-alcoholic drinks'}
                    </p>
                  </div>
                )}

                {/* Early setup access (提早入場佈置) — hours stepper */}
                <div className={`${addOnAvailableAt('early-setup', venue) ? '' : 'hidden '}p-5 rounded-2xl border ${earlySetupQty > 0 ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold">{locale === 'zh' ? '提早入場佈置' : 'Early Setup Access'}</p>
                      <p className="text-sm text-muted mt-1">
                        {locale === 'zh'
                          ? `提早開場俾你佈置場地，每小時 +HK$${addOnUnitPrice('early-setup', venue)}，最多 3 小時。佈置時段會鎖埋喺你嘅預訂入面。`
                          : `Get in early to decorate — +HK$${addOnUnitPrice('early-setup', venue)}/hr, max 3 hrs. The setup window is reserved with your booking.`}
                      </p>
                      {earlySetupQty > 0 && (
                        <p className="text-xs text-amber-700 mt-2">
                          🎈 {subtractHours(startTime, earlySetupQty)}–{startTime}{locale === 'zh' ? ' 提早入場佈置' : ' early setup'}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setEarlySetupQty(earlySetupQty - 1)}
                        disabled={earlySetupQty <= 0}
                        className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center disabled:opacity-30"
                      >−</button>
                      <span className="w-10 text-center font-bold">{earlySetupQty}{locale === 'zh' ? '小時' : 'h'}</span>
                      <button
                        type="button"
                        onClick={() => setEarlySetupQty(earlySetupQty + 1)}
                        disabled={earlySetupQty >= 3}
                        className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center disabled:opacity-30"
                      >+</button>
                    </div>
                  </div>
                </div>

                {/* Shisha Package — pipes + heads + per-head flavor selection */}
                {shishaCatalogEntry && addOnAvailableAt('shisha', venue) && (
                  <div className={`p-5 rounded-2xl border ${shishaHeads > 0 ? 'border-accent bg-accent/5' : 'border-charcoal/5'}`}>
                    <div className="mb-4">
                      <p className="font-semibold">{shishaCatalogEntry.name[locale]}</p>
                      <p className="text-sm text-muted mt-1">{shishaDescription(locale)}</p>
                      <p className="text-xs text-ink-soft mt-2">
                        {locale === 'zh'
                          ? '* 由外部供應商提供。需活動 2 日前預訂。'
                          : '* Provided by outside vendor. Order ≥ 2 days ahead.'}
                      </p>
                    </div>

                    {/* Pipes selector — 1 or 2 pill buttons */}
                    <div className="flex items-center justify-between gap-3 py-3 border-t border-white/40">
                      <div>
                        <p className="font-semibold text-sm">{locale === 'zh' ? '水煙支數' : 'Pipes'}</p>
                        <p className="text-xs text-ink-soft mt-0.5">
                          {locale === 'zh' ? '可同時開幾多支（場地最多 2 支）' : `How many simultaneous pipes (max ${SHISHA_MAX_PIPES})`}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {[1, 2].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setShishaPipes(n)}
                            disabled={tooSoonForExtras}
                            className={`px-4 py-1.5 rounded-pill text-sm font-semibold border transition disabled:opacity-30 ${
                              shishaPipes === n
                                ? 'bg-gradient-pink text-white border-transparent shadow-glow'
                                : 'bg-white/70 text-ink-soft border-charcoal/15 hover:bg-white'
                            }`}
                          >
                            {n} {locale === 'zh' ? '支' : `pipe${n > 1 ? 's' : ''}`}
                          </button>
                        ))}
                        {shishaHeads > 0 && (
                          <button
                            type="button"
                            onClick={() => setShishaHeads(0)}
                            className="px-3 py-1.5 rounded-pill text-xs font-medium bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200"
                          >
                            {locale === 'zh' ? '取消' : 'Remove'}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Heads stepper — only shown when pipes is selected */}
                    {shishaHeads > 0 && (
                      <div className="flex items-center justify-between gap-3 py-3 border-t border-white/40">
                        <div>
                          <p className="font-semibold text-sm">{locale === 'zh' ? '煙頭數' : 'Heads (total)'}</p>
                          <p className="text-xs text-ink-soft mt-0.5">
                            {locale === 'zh'
                              ? `最少 ${shishaPipes} 個（每支水煙最少 1 個頭）；額外每個 +$250`
                              : `Min ${shishaPipes} (each pipe needs 1); extras +$250 each`}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => setShishaHeads(shishaHeads - 1)}
                            disabled={shishaHeads <= shishaPipes || tooSoonForExtras}
                            className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed"
                          >
                            <Minus size={14} />
                          </button>
                          <span className="w-6 text-center font-semibold">{shishaHeads}</span>
                          <button
                            type="button"
                            onClick={() => setShishaHeads(shishaHeads + 1)}
                            disabled={shishaHeads >= 10 || tooSoonForExtras}
                            className="w-8 h-8 rounded-full border border-charcoal/20 flex items-center justify-center hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed"
                          >
                            <Plus size={14} />
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Per-head flavor pickers + setup + subtotal — when heads chosen */}
                    {shishaHeads > 0 && (
                      <div className="mt-3 space-y-3 border-t border-white/40 pt-4">
                        <p className="text-xs font-semibold text-ink-soft uppercase tracking-wider">
                          {locale === 'zh' ? '每個煙頭揀口味' : 'Pick a flavor per head'}
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {Array.from({ length: shishaHeads }, (_, i) => (
                            <label key={i} className="flex items-center gap-2 text-sm">
                              <span className="w-12 text-ink-soft shrink-0">
                                #{i + 1}
                              </span>
                              <select
                                value={shishaFlavors[i] || 'A'}
                                onChange={(e) => setShishaFlavor(i, e.target.value)}
                                className="flex-1 px-2 py-1.5 rounded-lg border border-charcoal/15 bg-white text-sm focus:outline-none focus:border-accent"
                              >
                                {shishaFlavorOptions().map((v) => (
                                  <option key={v.id} value={v.id}>{v.name[locale]}</option>
                                ))}
                              </select>
                            </label>
                          ))}
                        </div>

                        {/* Staff setup option */}
                        <label className="flex items-center gap-3 mt-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={shishaStaffSetup}
                            onChange={toggleShishaStaffSetup}
                            className="w-4 h-4"
                          />
                          <span className="text-sm">
                            {locale === 'zh'
                              ? `需要員工協助 setup（+HK$${shishaPrices().staffSetup}）`
                              : `Staff setup help (+HK$${shishaPrices().staffSetup})`}
                          </span>
                        </label>

                        {/* Staff-setup time — required when staffSetup
                         *  is checked. Time must be inside the booking
                         *  session so the supplier's staffer arrives
                         *  while the customer is on-site. */}
                        {shishaStaffSetup && (
                          <div className="ml-7 mt-1 p-3 rounded-xl bg-white/60 border border-charcoal/10 space-y-1.5">
                            <label className="block text-xs font-semibold text-ink">
                              {locale === 'zh' ? 'Setup 時間 *' : 'Setup time *'}
                            </label>
                            <select
                              value={shishaStaffSetupTime}
                              onChange={(e) => setShishaStaffSetupTime(e.target.value)}
                              className={`w-full px-3 py-1.5 rounded-lg border text-sm ${
                                shishaStaffSetupTime
                                  ? 'border-charcoal/15 bg-white'
                                  : 'border-rose-300 bg-rose-50 text-rose-700'
                              }`}
                            >
                              <option value="">
                                {startTime && endTime
                                  ? (locale === 'zh' ? `請揀（${startTime} – ${endTime} 內）` : `Pick a time (${startTime} – ${endTime})`)
                                  : (locale === 'zh' ? '請揀' : 'Pick a time')}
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
                            <p className="text-[11px] text-amber-700 leading-snug">
                              ⚠️ {locale === 'zh'
                                ? '請揀已喺場地內嘅時間。供應商會喺呢個時間派員上門幫手 setup。'
                                : 'Pick a time you\'ll already be on-site. The supplier will dispatch staff at this time to set up.'}
                            </p>
                          </div>
                        )}

                        {/* Live price preview */}
                        <div className="flex items-center justify-between pt-2 border-t border-white/40">
                          <span className="text-sm text-ink-soft">
                            {locale === 'zh' ? '小計' : 'Subtotal'}
                          </span>
                          <span className="font-bold">
                            HK${calcShishaPrice(shishaPipes, shishaHeads, shishaStaffSetup).toLocaleString()}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right: Pricing Summary (Sticky) */}
          <div className="lg:col-span-1">
            <div className="sticky top-24 bg-charcoal text-cream rounded-3xl p-8">
              <h2 className="text-xl font-bold mb-6">{t('summary')}</h2>

              {/* Breakdown */}
              <div className="space-y-4 mb-6">
                {pricing.breakdown.map((item, i) => (
                  <div key={i} className="flex items-start justify-between text-sm">
                    <span className="text-cream/70 flex-1 mr-4">{item.label[locale]}</span>
                    <span className="font-medium whitespace-nowrap">
                      {item.amount === 0 ? (locale === 'zh' ? '免費' : 'Free') : `HK$${item.amount.toLocaleString()}`}
                    </span>
                  </div>
                ))}
              </div>

              <div className="border-t border-cream/10 pt-4 mb-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-cream/70">{t('subtotal')}</span>
                  <span>HK${pricing.subtotal.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-cream/70">
                    {locale === 'zh' ? '按金（活動後退還）' : 'Security deposit (refunded after event)'}
                  </span>
                  <span>HK${pricing.securityDeposit.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-lg font-bold pt-2 border-t border-cream/10">
                  <span>{locale === 'zh' ? '總計' : 'Grand total'}</span>
                  <span>HK${pricing.grandTotal.toLocaleString()}</span>
                </div>
              </div>

              {/* Amount due now (highlighted) */}
              <div className="bg-cream/10 rounded-2xl p-5 mb-3">
                <div className="flex justify-between font-bold mb-2">
                  <span>
                    {pricing.canInstallment
                      ? (locale === 'zh' ? '應付（50% 確認預約）' : 'Due now (50% to confirm)')
                      : (locale === 'zh' ? '應付（全數確認預約）' : 'Due now (full to confirm)')}
                  </span>
                  <span>HK${pricing.deposit.toLocaleString()}</span>
                </div>
                <p className="text-xs text-cream/50">
                  {locale === 'zh'
                    ? '按金將於活動結束後 24 小時內退還（詳情請參閱預訂須知）'
                    : 'Security deposit will be refunded within 24 hours after the event'}
                </p>
              </div>

              {pricing.canInstallment && (
                <div className="bg-amber-500/15 text-amber-100 rounded-2xl p-4 mb-6 text-sm">
                  <p className="font-semibold mb-1">
                    {locale === 'zh' ? `尾數 HK$${(pricing.grandTotal - pricing.deposit).toLocaleString()}` : `Balance HK$${(pricing.grandTotal - pricing.deposit).toLocaleString()}`}
                  </p>
                  <p className="text-xs opacity-90">
                    {locale === 'zh' ? '須於活動前 2 日繳清，方可獲發場地門鎖密碼。' : 'Due 2 days before the event for venue passcode delivery.'}
                  </p>
                </div>
              )}

              {/* Installment Notice */}
              {pricing.canInstallment && (
                <div className="bg-accent/20 rounded-2xl p-4 mb-6 flex items-start gap-3">
                  <Info size={16} className="text-accent flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-medium">{t('installment')}</p>
                    <p className="text-xs text-cream/60 mt-1">{t('installmentNote')}</p>
                  </div>
                </div>
              )}

              {/* WhatsApp Contact (required for booking confirmation) */}
              <div className="mb-5 p-4 rounded-2xl bg-white/10 border border-white/20">
                <label className="text-xs text-cream/70 font-semibold uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <MessageCircle size={12} className="text-emerald-400" />
                  {locale === 'zh' ? 'WhatsApp 聯絡電話' : 'WhatsApp Contact'}
                  <span className="text-red-400">*</span>
                </label>
                {savedWhatsappPhone && !whatsappConfirmed && normalizeHkPhone(whatsappPhone) === normalizeHkPhone(savedWhatsappPhone) && (
                  <div className="mb-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
                    <p className="font-semibold mb-1.5">
                      {locale === 'zh' ? '請核對你的 WhatsApp 號碼' : 'Please confirm your WhatsApp number'}
                    </p>
                    <p className="mb-2">
                      {locale === 'zh' ? '上次預訂使用：' : 'Last used: '}
                      <span className="font-mono">{formatHkPhone(savedWhatsappPhone)}</span>
                    </p>
                    <button
                      type="button"
                      onClick={() => setWhatsappConfirmed(true)}
                      className="px-3 py-1 rounded-pill bg-emerald-500 text-white text-xs font-semibold hover:bg-emerald-600"
                    >
                      ✓ {locale === 'zh' ? '確認號碼正確' : 'Confirm number'}
                    </button>
                    <span className="text-cream/50 ml-2">
                      {locale === 'zh' ? '或喺下面修改' : 'or edit below'}
                    </span>
                  </div>
                )}
                <input
                  type="tel"
                  value={whatsappPhone}
                  onChange={(e) => {
                    setWhatsappPhone(e.target.value);
                    setWhatsappConfirmed(false);
                  }}
                  placeholder={locale === 'zh' ? '例如：9282 3060' : 'e.g. 9282 3060'}
                  className="w-full px-4 py-3 rounded-xl bg-cream/10 text-cream placeholder:text-cream/30 border border-cream/20 focus:outline-none focus:border-accent"
                />
                {whatsappPhone && !isWhatsappValid && (
                  <p className="text-xs text-red-400 mt-2 flex items-center gap-1">
                    <AlertCircle size={12} />
                    {locale === 'zh' ? '香港客戶：直接輸入 8 位電話號碼（唔使加 852）｜其他國家：請輸入「+」+ 國家區號 + 電話號碼' : 'HK: enter your 8-digit number (no 852 needed) | Other countries: enter “+”, country code and phone number'}
                  </p>
                )}
                {isWhatsappValid && whatsappReady && (
                  <p className="text-xs text-emerald-400 mt-2">
                    ✓ {formatHkPhone(whatsappPhone)} {locale === 'zh' ? '已確認' : 'confirmed'}
                  </p>
                )}
                <p className="text-[11px] text-cream/40 mt-2">
                  {locale === 'zh'
                    ? '我們會用此號碼以 WhatsApp 聯絡你確認預訂、發送場地密碼及處理當日查詢。'
                    : 'We will use this number on WhatsApp to confirm your booking, send the venue access code, and handle day-of enquiries.'}
                </p>
              </div>

              {/* Terms Agreement */}
              <label className="flex items-start gap-3 mb-6 cursor-pointer">
                <input
                  type="checkbox"
                  checked={agreedToTerms}
                  onChange={(e) => setAgreedToTerms(e.target.checked)}
                  className="w-5 h-5 accent-accent mt-0.5 flex-shrink-0"
                />
                <span className="text-sm text-cream/70">
                  {locale === 'zh' ? (
                    <>
                      我已閱讀並同意遵守
                      <Link href="/guidelines" className="text-accent underline hover:text-accent/80" target="_blank">
                        預訂須知
                      </Link>
                      <span className="text-red-400 ml-1">*</span>
                    </>
                  ) : (
                    <>
                      I have read and agree to the{' '}
                      <Link href="/guidelines" className="text-accent underline hover:text-accent/80" target="_blank">
                        Booking Guidelines
                      </Link>
                      <span className="text-red-400 ml-1">*</span>
                    </>
                  )}
                </span>
              </label>

              {/* CTA */}
              <button
                className="w-full bg-accent text-white py-4 rounded-xl font-bold text-lg hover:bg-accent/90 transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={!canProceed || isSubmitting}
                onClick={async () => {
                  if (!user) {
                    setAuthModalOpen(true);
                    return;
                  }
                  setSubmitError(null);
                  setIsSubmitting(true);
                  try {
                    const e164 = normalizeHkPhone(whatsappPhone);
                    if (e164) {
                      try { await updateUserWhatsapp(user.uid, e164); } catch { /* non-blocking */ }
                    }

                    // Buffer the form payload into sessionStorage and hand
                    // off to /confirm/new. We deliberately DO NOT call
                    // createBooking here — no Firestore row, no
                    // blocked_slots, no Google Calendar event. The booking
                    // is materialized only once the customer picks a
                    // payment method on the confirm page. (See
                    // lib/bookingCheckoutDraft.ts for rationale.)
                    saveBookingCheckoutDraft({
                      source: 'venue',
                      branchSlug: slug,
                      venueId: venue.id,
                      date: selectedDate,
                      startTime,
                      endTime,
                      ...(endDate ? { endDate } : {}),
                      hours,
                      guestCount,
                      adultCount,
                      childCount,
                      isWeekend,
                      addOns: selectedAddOns,
                      hasBYOFood,
                      pricing: {
                        baseCharge: pricing.baseCharge,
                        addOnTotal: pricing.addOnTotal,
                        subtotal: pricing.subtotal,
                        securityDeposit: pricing.securityDeposit,
                        deposit: pricing.deposit,
                      },
                      ...(e164 ? { whatsappPhone: e164 } : {}),
                    });
                    router.push(`/book/${slug}/confirm/new`);
                  } catch (err) {
                    console.error('Booking checkout-draft save failed:', err);
                    setSubmitError(
                      locale === 'zh'
                        ? '預訂提交失敗，請稍後再試或聯絡客服。'
                        : 'Booking submission failed. Please try again or contact support.'
                    );
                    setIsSubmitting(false);
                  }
                }}
              >
                {isSubmitting
                  ? (locale === 'zh' ? '處理中…' : 'Processing…')
                  : t('proceed')}
                {!isSubmitting && <ArrowRight size={18} />}
              </button>

              {lastMinuteBlocker && (
                <div className="mt-3 p-4 bg-red-50 rounded-xl flex flex-col gap-3 border border-red-200">
                  <div className="flex items-start gap-3">
                    <AlertCircle size={18} className="text-red-500 flex-shrink-0 mt-0.5" />
                    <p className="text-sm text-red-700 leading-relaxed">
                      {locale === 'zh'
                        ? '由於預約時間將近，請客人 WhatsApp 聯絡客服查詢安排。'
                        : 'Your slot is too close to now — please contact CS via WhatsApp to arrange.'}
                    </p>
                  </div>
                  <a
                    href={`https://wa.me/${process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || '85292823060'}?text=${encodeURIComponent(
                      locale === 'zh'
                        ? `你好，我想預約 ${venue.name.zh}，${selectedDate} ${startTime} – ${endTime}（${hours} 小時）`
                        : `Hi, I'd like to book ${venue.name.en} on ${selectedDate} ${startTime}–${endTime} (${hours} h)`
                    )}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-500 text-white font-semibold text-sm hover:bg-emerald-600 transition-colors self-start"
                  >
                    <MessageCircle size={16} />
                    {locale === 'zh' ? 'WhatsApp 客服' : 'WhatsApp CS'}
                  </a>
                </div>
              )}
              {selectedDate && !whatsappReady && (
                <p className="text-xs text-red-400 mt-3 text-center">
                  {locale === 'zh' ? '請填寫並確認 WhatsApp 聯絡號碼' : 'Please fill in and confirm your WhatsApp number'}
                </p>
              )}
              {!hotpotSoupOK && (
                <p className="text-xs text-red-400 mt-3 text-center">
                  {locale === 'zh' ? '請先為火鍋套餐揀湯底' : 'Please choose the soup base for your hotpot package'}
                </p>
              )}
              {!agreedToTerms && selectedDate && whatsappReady && (
                <p className="text-xs text-red-400 mt-3 text-center">
                  {locale === 'zh' ? '請先同意預訂須知' : 'Please agree to the Booking Guidelines'}
                </p>
              )}
              {submitError && (
                <p className="text-xs text-red-500 mt-3 text-center">{submitError}</p>
              )}
            </div>
          </div>
        </div>
      </div>

      <AuthModal isOpen={authModalOpen} onClose={() => setAuthModalOpen(false)} />

      <CateringPickerModal
        open={cateringModalOpen}
        initial={cateringSelection}
        locale={locale}
        bookingDate={selectedDate}
        bookingStartTime={startTime}
        bookingEndTime={endTime}
        onClose={() => setCateringModalOpen(false)}
        onSave={(sel) => {
          setSelectedAddOns((prev) => {
            const others = prev.filter((a) => a.id !== 'catering');
            return [...others, { id: 'catering', quantity: 1, options: sel }];
          });
          setCateringModalOpen(false);
        }}
        onRemove={() => {
          setSelectedAddOns((prev) => prev.filter((a) => a.id !== 'catering'));
          setCateringModalOpen(false);
        }}
      />
    </div>
  );
}
