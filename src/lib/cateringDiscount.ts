// 美食到會 按送貨日期折扣 (Heidi 2026-11-29): the supplier prices a
// December delivery by its DATE — 1/12–10/12 75折, 11/12–17/12 88折, and so
// on — so staff keep a table of date ranges in 附加服務管理 and every
// surface that prices catering (customer modal, 後台 forms, the server)
// resolves the booking date through THIS module. Only the 人數套餐 tier
// price is discounted; 額外每盤 and 追加款式 (A1 …) stay at full price,
// as the supplier's table says (追加款式除外).
//
// PURE — no firebase, no react, no pricing import (pricing imports this).

export interface CateringDateDiscount {
  /** First delivery date the discount covers (YYYY-MM-DD, inclusive). */
  start: string;
  /** Last delivery date it covers (YYYY-MM-DD, inclusive). */
  end: string;
  /** Percent of the tier price the customer pays: 75 = 75折, 88 = 88折. */
  pct: number;
  /** Staff note, e.g. 聖誕早鳥. */
  note?: string;
  /** The supplier's own discounted tier prices, by tier id, where they
   *  differ from the rounded percentage (their table has $2,418 for a
   *  75折 $3,218 tier, not $2,414). Blank = Math.round(price × pct / 100). */
  tierPrices?: Record<string, number>;
}

/** The pct stamped on a booking sold at full price. */
export const NO_CATERING_DISCOUNT_PCT = 100;

export const MAX_CATERING_DISCOUNT_ROWS = 60;
const MAX_NOTE_LEN = 80;
const MAX_PRICE = 100000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIER_ID = /^[a-z0-9-]{1,40}$/;

export const isIsoDate = (v: unknown): v is string => typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** The discount that applies to a delivery on `date`, or null. Rows are
 *  checked in order, so the first matching row wins should two overlap
 *  (the admin form refuses to save overlaps). */
export function cateringDiscountFor(
  date: string | null | undefined,
  rules: readonly CateringDateDiscount[] | null | undefined,
): CateringDateDiscount | null {
  if (!isIsoDate(date) || !rules || rules.length === 0) return null;
  for (const r of rules) {
    if (!isIsoDate(r.start) || !isIsoDate(r.end)) continue;
    if (r.start <= date && date <= r.end && isValidPct(r.pct)) return r;
  }
  return null;
}

/** The percent of the tier price charged on `date` — 100 when no discount. */
export function cateringDiscountPctFor(
  date: string | null | undefined,
  rules: readonly CateringDateDiscount[] | null | undefined,
): number {
  return cateringDiscountFor(date, rules)?.pct ?? NO_CATERING_DISCOUNT_PCT;
}

/** A tier's price under a discount row: the supplier's exact price for
 *  that tier when staff typed one, else the percentage rounded to the
 *  dollar. No row = the price as is. */
export function discountedCateringTierPrice(
  tierId: string,
  basePrice: number,
  rule: CateringDateDiscount | null | undefined,
): number {
  if (!rule || !isValidPct(rule.pct) || rule.pct >= NO_CATERING_DISCOUNT_PCT) return basePrice;
  const exact = rule.tierPrices?.[tierId];
  if (typeof exact === 'number' && Number.isFinite(exact) && exact >= 0) return exact;
  return Math.round(basePrice * rule.pct / 100);
}

/** 75 → "75折" / "25% off". */
export function formatCateringDiscount(pct: number, locale: 'zh' | 'en'): string {
  const clean = Math.round(pct * 100) / 100;
  return locale === 'zh' ? `${clean}折` : `${Math.round((100 - clean) * 100) / 100}% off`;
}

/** Row indexes whose date range overlaps another row's — for the admin
 *  form to point at. Rows with bad dates are skipped. */
export function cateringDiscountOverlaps(rules: readonly Pick<CateringDateDiscount, 'start' | 'end'>[]): number[] {
  const out = new Set<number>();
  for (let i = 0; i < rules.length; i++) {
    const a = rules[i];
    if (!isIsoDate(a.start) || !isIsoDate(a.end) || a.start > a.end) continue;
    for (let j = i + 1; j < rules.length; j++) {
      const b = rules[j];
      if (!isIsoDate(b.start) || !isIsoDate(b.end) || b.start > b.end) continue;
      if (a.start <= b.end && b.start <= a.end) { out.add(i); out.add(j); }
    }
  }
  return Array.from(out).sort((x, y) => x - y);
}

function isValidPct(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= NO_CATERING_DISCOUNT_PCT;
}

function cleanPct(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return isValidPct(n) ? Math.round(n * 100) / 100 : null;
}

function cleanPrice(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= MAX_PRICE ? Math.round(n * 100) / 100 : null;
}

/** Keep only well-formed rows (valid dates in order, a pct in (0, 100],
 *  tidy note and exact prices), in the order given. Undefined when none
 *  survive, so an empty table stores nothing. */
export function sanitizeCateringDateDiscounts(raw: unknown): CateringDateDiscount[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CateringDateDiscount[] = [];
  for (const item of raw) {
    if (out.length >= MAX_CATERING_DISCOUNT_ROWS) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const start = typeof r.start === 'string' ? r.start.trim() : '';
    const end = typeof r.end === 'string' ? r.end.trim() : '';
    const pct = cleanPct(r.pct);
    if (!isIsoDate(start) || !isIsoDate(end) || start > end || pct === null) continue;
    const row: CateringDateDiscount = { start, end, pct };
    const note = typeof r.note === 'string' ? r.note.trim().slice(0, MAX_NOTE_LEN) : '';
    if (note) row.note = note;
    if (r.tierPrices && typeof r.tierPrices === 'object') {
      const prices: Record<string, number> = {};
      for (const [tierId, p] of Object.entries(r.tierPrices as Record<string, unknown>)) {
        const cp = cleanPrice(p);
        if (cp !== null && TIER_ID.test(tierId)) prices[tierId] = cp;
      }
      if (Object.keys(prices).length > 0) row.tierPrices = prices;
    }
    out.push(row);
  }
  return out.length > 0 ? out : undefined;
}
