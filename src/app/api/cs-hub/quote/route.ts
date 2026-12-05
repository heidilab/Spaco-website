import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { loadAllVenuesServer } from '@/lib/venueRegistryServer';
import { conflictIdsFor } from '@/lib/venueConflicts';
import { getHoliday } from '@/lib/hkHolidays';
import { getPeakDayAdmin } from '@/lib/peakDaysAdmin';
import { resolvePeakRule, effectiveMinGuests, effectiveMinHours, swSplitBlocked } from '@/lib/peakDayRules';
import { loadAddOnConfigServer } from '@/lib/addOnConfigServer';
import { loadBookingRulesServer } from '@/lib/bookingRulesServer';
import { addOnBlockedBySettings } from '@/lib/addOnConfig';
import { calculatePricing, calculateDeposit, adultEquivalent, venueDrinksIncluded, stampAddOnPrices, allAddOns, addOnAvailableAt, addOnUnitPrice } from '@/lib/pricing';
import { calcPromoDiscount } from '@/lib/promoCodes';
import { promoEligibilityReason } from '@/lib/promoEligibility';
import { getBookingRules } from '@/lib/bookingRules';
import { buildBusyIntervals, bookableStarts, type BusyRow } from '@/lib/csHubAvailability';
import { parseQuoteParams, bookingEnd, bookingUrl, zhDate, hk, toMin, startRanges, siteOrigin, QUOTE_FIRST_START_MIN, QUOTE_LAST_START_MIN, type QuoteParams } from '@/lib/csHubQuote';
import type { PromoCode, Venue } from '@/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Weekend pricing tier, as the booking flow decides it: Fri, Sat, a
 *  public holiday, or the eve of one. */
function calendarWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (day === 5 || day === 6) return true;
  if (getHoliday(date)?.type === 'public') return true;
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return getHoliday(next.toISOString().slice(0, 10))?.type === 'public';
}

/** Add-ons the quote can price by id. 到會 (a menu) and 提早入場 are
 *  chosen on the website; hotpot soups are picked at booking time. */
const EXCLUDED_EXTRAS = new Set(['catering', 'early-setup', 'hotpot-extra-soup']);

function extrasFor(venue: Venue) {
  return allAddOns()
    .filter((a) => !EXCLUDED_EXTRAS.has(a.id) && addOnAvailableAt(a.id, venue) && !addOnBlockedBySettings(a.id, venue.id))
    .map((a) => {
      const price = addOnUnitPrice(a.id, venue);
      const unit = a.unit === 'person' ? '每位 ' : '';
      return { id: a.id, name: a.name, unit: a.unit, price: a.id === 'shisha' ? `${hk(price)} 起（1 支）` : `${unit}${hk(price)}` };
    });
}

/**
 * GET /api/cs-hub/quote?venue=&date=&start=&hours=&guests=&extras=&code=
 * Authorization: Bearer <CS_HUB_SECRET>
 *
 * A firm quote for Heidi's CS Hub (2026-12-06), priced by the same
 * calculatePricing the website charges with: weekend tier, 特別日子
 * surcharge and raised minimums, add-ons at today's 附加服務管理 prices,
 * promo code, security deposit and the upfront amount. Rule failures
 * come back as `ok:false` with Chinese `errors` the AI can relay, plus
 * `suggestions`. `bookingUrl` opens the booking page pre-filled.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CS_HUB_SECRET;
  const auth = req.headers.get('authorization') || '';
  if (!secret || auth !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = parseQuoteParams(req.nextUrl.searchParams);
  if (!parsed.params) return NextResponse.json({ error: parsed.errors.join('；'), errors: parsed.errors }, { status: 400 });
  const p: QuoteParams = parsed.params;

  const [venues] = await Promise.all([loadAllVenuesServer(), loadAddOnConfigServer(), loadBookingRulesServer()]);
  const venue = venues.find((v) => v.id === p.venue || v.slug === p.venue);
  if (!venue || venue.active === false) {
    return NextResponse.json({ ok: false, errors: [`搵唔到場地「${p.venue}」`], venues: venues.filter((v) => v.active !== false).map((v) => ({ id: v.id, name: v.name })) });
  }
  const extrasAvailable = extrasFor(venue);
  const errors: string[] = [];
  const suggestions: string[] = [];
  const fail = () => NextResponse.json({ ok: false, errors, suggestions, extrasAvailable });

  // ── date / time rules (the booking page's) ──
  const startMin = toMin(p.start);
  if (startMin < QUOTE_FIRST_START_MIN || startMin > QUOTE_LAST_START_MIN) errors.push('開始時間要喺 08:00 至 23:45 之間');
  const end = bookingEnd(p.date, p.start, p.hours);
  if (Date.parse(`${p.date}T${p.start}:00+08:00`) <= Date.now()) errors.push('呢個日期時間已經過咗');
  if (errors.length) return fail();

  // ── 特別日子 / weekend tier / minimums ──
  const peakCfg = await getPeakDayAdmin(p.date);
  const peakRule = resolvePeakRule(peakCfg, venue.id);
  const weekend = calendarWeekend(p.date) || peakRule?.forceWeekendRate === true;
  const tierKey = weekend ? 'weekend' : 'weekday';
  const minHours = effectiveMinHours(venue.minHours[tierKey], peakRule);
  const minGuests = effectiveMinGuests(venue.minGuests ? venue.minGuests[tierKey] : venue.capacity.min, peakRule);
  const when = zhDate(p.date);
  if (p.hours < minHours) {
    errors.push(`${when}${venue.name.zh}最少要租 ${minHours} 小時`);
    suggestions.push(`改為 ${minHours} 小時`);
  }
  if (p.guests < minGuests) {
    errors.push(`${when}${venue.name.zh}最少 ${minGuests} 人`);
    suggestions.push(`改為 ${minGuests} 人`);
  }
  if (p.guests > venue.capacity.max) {
    errors.push(`${venue.name.zh}最多 ${venue.capacity.max} 人`);
    const bigger = venues.filter((v) => v.active !== false && v.id !== venue.id && v.capacity.max >= p.guests).map((v) => v.name.zh);
    if (bigger.length) suggestions.push(`可以考慮：${bigger.join('、')}`);
  }
  if (swSplitBlocked(peakCfg, venue.id)) {
    errors.push(`${when}上環只接受全層（A+B）預訂，Room A / B 暫時唔分開租`);
    suggestions.push('改為上環全層 sw-ab');
  }
  if (errors.length) return fail();

  // ── extras ──
  const equiv = adultEquivalent(p.guests, 0);
  const addOns: Array<{ id: string; quantity: number }> = [];
  for (const e of p.extras) {
    const def = extrasAvailable.find((a) => a.id === e.id);
    if (!def) {
      if (EXCLUDED_EXTRAS.has(e.id)) errors.push(e.id === 'catering' ? '美食到會請喺網站預約頁揀餐單，呢度報唔到價' : `加購項目「${e.id}」要喺網站預約頁揀`);
      else errors.push(`${venue.name.zh}冇「${e.id}」呢個加購項目`);
      continue;
    }
    addOns.push({ id: e.id, quantity: e.quantity > 0 ? e.quantity : (def.unit === 'person' ? equiv : 1) });
  }
  if (errors.length) { suggestions.push(`可選加購：${extrasAvailable.map((a) => `${a.id}（${a.name.zh}）`).join('、')}`); return fail(); }

  // ── availability (same data as /api/cs-hub/availability) ──
  const ids = new Set(conflictIdsFor(venue.id, venues));
  const isProd = process.env.VERCEL_ENV === 'production';
  const snap = await adminDb.collection('blocked_slots').where('date', '>=', p.date).where('date', '<=', end.endDate).get();
  const rows: BusyRow[] = [];
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as { venueId?: string; date?: string; startTime?: string; endTime?: string; isTest?: boolean };
    if (!s.venueId || !ids.has(s.venueId) || (isProd && s.isTest)) return;
    if (typeof s.date !== 'string' || typeof s.startTime !== 'string' || typeof s.endTime !== 'string') return;
    rows.push({ date: s.date, startTime: s.startTime, endTime: s.endTime });
  });
  const busy = buildBusyIntervals(rows, p.date, end.endDate);
  const wantStart = Date.parse(`${p.date}T${p.start}:00+08:00`);
  const wantEnd = Date.parse(`${end.endDate}T${end.endTime}:00+08:00`) + 60 * 60_000;   // + cleaning buffer
  const available = !busy.some((b) => wantStart < Date.parse(b.end) && Date.parse(b.start) < wantEnd);
  if (!available) {
    errors.push(`${when}${venue.name.zh} ${p.start} 開始嘅 ${p.hours} 小時已經有人預訂`);
    const alt = bookableStarts(busy, p.date, p.hours).filter((t) => t !== p.start);
    if (alt.length) suggestions.push(`同一日 ${startRanges(alt)} 開始都可以`);
    else suggestions.push('同一日已經冇其他時段，可以問客人改日子或者另一間分店');
    return fail();
  }

  // ── price, exactly as the website does ──
  const stamped = stampAddOnPrices(addOns, venue, null, p.date);
  const calc = calculatePricing(venue, weekend, p.hours, p.guests, stamped, 0, peakRule?.surchargePerHead || 0, undefined, undefined, p.date);
  const lines = calc.breakdown.map((b) => ({ label: b.label.zh, amount: Math.round(b.amount) }));
  let promoDiscount = 0;
  let promoLine: string | null = null;
  const notes: string[] = [];
  if (p.code) {
    const pcSnap = await adminDb.collection('promo_codes').where('code', '==', p.code).limit(1).get();
    const pc = pcSnap.empty ? null : ({ id: pcSnap.docs[0].id, ...pcSnap.docs[0].data() } as PromoCode);
    const drinksCost = venueDrinksIncluded(venue, venue.id) || !addOns.some((a) => a.id === 'drinks') ? 0 : Math.round(25 * equiv);
    const d = pc && pc.enabled !== false && !promoEligibilityReason(pc, { venueId: venue.id, date: p.date, endDate: end.endDate })
      ? calcPromoDiscount(pc, { subtotal: calc.subtotal, baseCharge: calc.baseCharge, adultEquiv: equiv, drinksCost, venueId: venue.id, date: p.date, endDate: end.endDate })
      : null;
    const soldOut = !!pc && pc.totalUsageLimit != null && pc.totalUsageCount >= pc.totalUsageLimit;
    if (d && d.amount > 0 && !soldOut) {
      promoDiscount = Math.min(d.amount, calc.subtotal);
      promoLine = `優惠碼 ${p.code}`;
      lines.push({ label: promoLine, amount: -Math.round(promoDiscount) });
    } else {
      notes.push(`優惠碼 ${p.code} 唔適用（${!pc ? '冇呢個碼' : soldOut ? '已用完' : '唔符合條件或已過期'}），以下報價未計優惠`);
    }
  }
  const subtotal = Math.round(calc.subtotal - promoDiscount);
  const total = subtotal + calc.securityDeposit;
  const payNow = calculateDeposit(total, p.date);
  const rules = getBookingRules();
  notes.unshift(`按金 ${hk(calc.securityDeposit)}（可退）已計入總數，活動後退回`);
  if (payNow < total) notes.push(`預約時先付 ${hk(payNow)}（${rules.installmentPct}%），餘款 ${hk(total - payNow)} 於活動前 ${rules.balanceDueDaysBefore} 日付清`);
  else notes.push(`預約時全數付清 ${hk(total)}`);
  if (addOns.some((a) => a.id.startsWith('hotpot-'))) notes.push('火鍋湯底喺預約頁揀');
  if (peakRule?.surchargePerHead) notes.push(`${when}係特別日子${peakCfg?.note ? `（${peakCfg.note}）` : ''}，已計每位附加費 ${hk(peakRule.surchargePerHead)}`);

  const origin = siteOrigin(process.env.VERCEL_ENV);
  return NextResponse.json({
    ok: true,
    currency: 'HKD',
    venue: { id: venue.id, name: venue.name },
    date: p.date, start: p.start, end: end.endTime, endDate: end.endDate, hours: p.hours, guests: p.guests,
    weekendRate: weekend, peak: !!peakRule, peakLabel: peakCfg?.note || null,
    minHours, minGuests, available: true,
    lines,
    subtotal,
    deposit: calc.securityDeposit,
    total,
    payNow,
    notes,
    bookingUrl: bookingUrl(origin, venue.slug, p),
    extrasAvailable,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
