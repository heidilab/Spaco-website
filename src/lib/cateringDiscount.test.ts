/**
 * 美食到會 按送貨日期折扣 (Heidi 2026-11-29).
 *
 * The supplier's December table: 1/12–10/12 75折, 11/12–17/12 88折,
 * 18/12–27/12 full price, 28/12–30/12 75折, 31/12–3/1 88折 — by DELIVERY
 * date, not order date. Only the 人數套餐 tier price is discounted;
 * 額外每盤 and 追加款式 stay at full price. These tests pin that every
 * pricing path (pure calc, sold-total stamping, calculatePricing) reads
 * the same table and that a customer can never send the discount in.
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  cateringDiscountFor, cateringDiscountPctFor, discountedCateringTierPrice, formatCateringDiscount,
  cateringDiscountOverlaps, sanitizeCateringDateDiscounts, type CateringDateDiscount,
} from './cateringDiscount';
import { sanitizeAddOnConfig, setAddOnConfig } from './addOnConfig';
import { cateringTiersOn, cateringDiscountPctOn } from './cateringCatalog';
import {
  calcCateringTotal, stampAddOnPrices, keepSoldTotals, addOnEntryTotal, calculatePricing,
} from './pricing';
import { validateAddOns } from './bookingSecurity';
import { venues } from './venues';
import type { AddOnOptions } from '@/types';

type Entry = { id: string; quantity: number; options?: AddOnOptions };

// The supplier's Christmas table, with Heidi's 後台 base prices.
const XMAS: CateringDateDiscount[] = [
  { start: '2026-12-01', end: '2026-12-10', pct: 75 },
  { start: '2026-12-11', end: '2026-12-17', pct: 88 },
  { start: '2026-12-28', end: '2026-12-30', pct: 75, note: '聖誕後' },
  { start: '2026-12-31', end: '2027-01-03', pct: 88 },
];
const TIER_PRICES = { 'tier-10': 2428, 'tier-13': 3218, 'tier-17': 4018, 'tier-28': 6020, 'tier-38': 8000 };
const CONFIG = sanitizeAddOnConfig({ catering: { tierPrices: TIER_PRICES, extraDishFee: 208, dateDiscounts: XMAS } });
const cwb = venues.find((v) => v.id === 'cwb')!;

afterEach(() => setAddOnConfig({}));

describe('cateringDiscountFor — which row covers a delivery date', () => {
  it('matches inclusive ranges, by delivery date', () => {
    expect(cateringDiscountFor('2026-12-01', XMAS)?.pct).toBe(75);
    expect(cateringDiscountFor('2026-12-10', XMAS)?.pct).toBe(75);
    expect(cateringDiscountFor('2026-12-11', XMAS)?.pct).toBe(88);
    expect(cateringDiscountFor('2026-12-17', XMAS)?.pct).toBe(88);
    expect(cateringDiscountFor('2026-12-30', XMAS)?.pct).toBe(75);
    expect(cateringDiscountFor('2027-01-03', XMAS)?.pct).toBe(88);
  });

  it('returns null outside every range, with no table, or with a bad date', () => {
    expect(cateringDiscountFor('2026-12-18', XMAS)).toBeNull(); // 原價
    expect(cateringDiscountFor('2026-12-27', XMAS)).toBeNull();
    expect(cateringDiscountFor('2026-11-30', XMAS)).toBeNull();
    expect(cateringDiscountFor('2027-01-04', XMAS)).toBeNull();
    expect(cateringDiscountFor('2026-12-05', [])).toBeNull();
    expect(cateringDiscountFor('2026-12-05', undefined)).toBeNull();
    expect(cateringDiscountFor(undefined, XMAS)).toBeNull();
    expect(cateringDiscountFor('5/12/2026', XMAS)).toBeNull();
    expect(cateringDiscountPctFor('2026-12-18', XMAS)).toBe(100);
    expect(cateringDiscountPctFor('2026-12-05', XMAS)).toBe(75);
  });

  it('skips a row whose dates are broken instead of matching everything', () => {
    const rows = [{ start: '', end: '', pct: 50 }, ...XMAS];
    expect(cateringDiscountFor('2026-12-05', rows)?.pct).toBe(75);
    expect(cateringDiscountFor('2026-12-20', rows)).toBeNull();
  });
});

describe('discountedCateringTierPrice', () => {
  it('rounds the percentage to the dollar', () => {
    const r75 = { start: '2026-12-01', end: '2026-12-10', pct: 75 };
    expect(discountedCateringTierPrice('tier-10', 2428, r75)).toBe(1821);
    expect(discountedCateringTierPrice('tier-28', 6020, r75)).toBe(4515);
    expect(discountedCateringTierPrice('tier-38', 8000, r75)).toBe(6000);
    const r88 = { start: '2026-12-11', end: '2026-12-17', pct: 88 };
    expect(discountedCateringTierPrice('tier-28', 6020, r88)).toBe(5298);
    expect(discountedCateringTierPrice('tier-38', 8000, r88)).toBe(7040);
  });

  it("uses the supplier's exact tier price when staff typed one", () => {
    const rule = { start: '2026-12-01', end: '2026-12-10', pct: 75, tierPrices: { 'tier-10': 1820, 'tier-13': 2418 } };
    expect(discountedCateringTierPrice('tier-10', 2428, rule)).toBe(1820);
    expect(discountedCateringTierPrice('tier-13', 3218, rule)).toBe(2418);
    expect(discountedCateringTierPrice('tier-17', 4018, rule)).toBe(3014); // no exact → rounded
  });

  it('leaves the price alone with no rule or a 100% rule', () => {
    expect(discountedCateringTierPrice('tier-10', 2428, null)).toBe(2428);
    expect(discountedCateringTierPrice('tier-10', 2428, { start: '2026-12-01', end: '2026-12-10', pct: 100 })).toBe(2428);
  });

  it('formats as 折 / % off', () => {
    expect(formatCateringDiscount(75, 'zh')).toBe('75折');
    expect(formatCateringDiscount(88, 'en')).toBe('12% off');
  });
});

describe('cateringDiscountOverlaps + sanitizeCateringDateDiscounts', () => {
  it('points at rows whose ranges overlap', () => {
    expect(cateringDiscountOverlaps(XMAS)).toEqual([]);
    expect(cateringDiscountOverlaps([
      { start: '2026-12-01', end: '2026-12-10' },
      { start: '2026-12-10', end: '2026-12-17' }, // shares 10/12
      { start: '2026-12-20', end: '2026-12-25' },
    ])).toEqual([0, 1]);
  });

  it('keeps only well-formed rows and drops an empty table', () => {
    expect(sanitizeCateringDateDiscounts(undefined)).toBeUndefined();
    expect(sanitizeCateringDateDiscounts([])).toBeUndefined();
    expect(sanitizeCateringDateDiscounts([
      { start: '2026-12-01', end: '2026-12-10', pct: '75', note: '  早鳥 ', tierPrices: { 'tier-10': '1820', bad: -1 } },
      { start: '2026-12-11', end: '2026-12-10', pct: 88 },  // end before start
      { start: '2026-12-11', end: '2026-12-17', pct: 0 },   // free is not a discount
      { start: '2026-12-11', end: '2026-12-17', pct: 120 }, // over 100
      { start: '2026-12-11', end: '2026-12-17', pct: 88, tierPrices: 'x' },
      'junk',
    ])).toEqual([
      { start: '2026-12-01', end: '2026-12-10', pct: 75, note: '早鳥', tierPrices: { 'tier-10': 1820 } },
      { start: '2026-12-11', end: '2026-12-17', pct: 88 },
    ]);
  });

  it('rides along in the add-on settings doc', () => {
    expect(CONFIG.catering?.dateDiscounts).toEqual(XMAS);
    expect(sanitizeAddOnConfig({ catering: { dateDiscounts: 'nope' } }).catering?.dateDiscounts).toBeUndefined();
  });
});

describe('cateringTiersOn / calcCateringTotal — the price for the delivery date', () => {
  it('discounts only the tier price; extras and 追加款式 stay at full price', () => {
    const tiers = cateringTiersOn('2026-12-05', CONFIG);
    expect(tiers.find((t) => t.id === 'tier-10')).toMatchObject({ basePrice: 2428, price: 1821, discountPct: 75 });
    expect(tiers.find((t) => t.id === 'tier-38')).toMatchObject({ basePrice: 8000, price: 6000, discountPct: 75 });
    // 14 portions on a 12-pick tier + one A1 drink on a 75折 day.
    const dishes = [...Array(14).fill('102'), 'A1'];
    expect(calcCateringTotal({ tierId: 'tier-10', dishCodes: dishes }, CONFIG, '2026-12-05')).toBe(1821 + 2 * 208 + 298);
    expect(calcCateringTotal({ tierId: 'tier-10', dishCodes: dishes }, CONFIG, '2026-12-14')).toBe(2137 + 2 * 208 + 298);
    expect(calcCateringTotal({ tierId: 'tier-10', dishCodes: dishes }, CONFIG, '2026-12-20')).toBe(2428 + 2 * 208 + 298);
  });

  it('is the full price with no date or no table', () => {
    expect(cateringTiersOn(undefined, CONFIG).find((t) => t.id === 'tier-10')).toMatchObject({ price: 2428, discountPct: 100 });
    expect(calcCateringTotal({ tierId: 'tier-10', dishCodes: ['101'] }, CONFIG)).toBe(2428);
    expect(calcCateringTotal({ tierId: 'tier-10', dishCodes: ['101'] }, sanitizeAddOnConfig({}), '2026-12-05')).toBe(1808);
    expect(cateringDiscountPctOn('2026-12-05', sanitizeAddOnConfig({}))).toBe(100);
  });
});

describe('sold totals follow the delivery date', () => {
  const catering: Entry = { id: 'catering', quantity: 1, options: { tierId: 'tier-10', dishCodes: ['101', '102'] } };

  it('stamps the discounted total and the pct it used', () => {
    setAddOnConfig(CONFIG);
    const sold = stampAddOnPrices<Entry>([catering], cwb, null, '2026-12-05');
    expect(sold[0].options?.soldTotal).toBe(1821);
    expect(sold[0].options?.cateringDiscountPct).toBe(75);
    const full = stampAddOnPrices<Entry>([catering], cwb, null, '2026-12-20');
    expect(full[0].options?.soldTotal).toBe(2428);
    expect(full[0].options?.cateringDiscountPct).toBe(100);
  });

  it('keeps a stored total while the selection and the date\'s discount are unchanged', () => {
    setAddOnConfig(CONFIG);
    const stored = stampAddOnPrices<Entry>([catering], cwb, null, '2026-12-05');
    // Prices go up afterwards — the booking keeps what it was sold at.
    setAddOnConfig(sanitizeAddOnConfig({ catering: { tierPrices: { 'tier-10': 9999 }, dateDiscounts: XMAS } }));
    const same = stampAddOnPrices<Entry>([catering], cwb, stored, '2026-12-08');
    expect(same[0].options?.soldTotal).toBe(1821);
    expect(same[0].options?.cateringDiscountPct).toBe(75);
  });

  it('re-prices when the booking moves to a date with a different discount', () => {
    setAddOnConfig(CONFIG);
    const stored = stampAddOnPrices<Entry>([catering], cwb, null, '2026-12-05');
    const moved = stampAddOnPrices<Entry>([catering], cwb, stored, '2026-12-20');
    expect(moved[0].options?.soldTotal).toBe(2428);
    expect(moved[0].options?.cateringDiscountPct).toBe(100);
    const back = stampAddOnPrices<Entry>([catering], cwb, moved, '2026-12-14');
    expect(back[0].options?.soldTotal).toBe(2137);
    expect(back[0].options?.cateringDiscountPct).toBe(88);
  });

  it('keeps a total stamped before discounts existed (no pct) whatever the date', () => {
    setAddOnConfig(CONFIG);
    const legacy: Entry[] = [{ ...catering, options: { ...catering.options, soldTotal: 2428 } }];
    expect(keepSoldTotals([catering], legacy, '2026-12-05')[0].options?.soldTotal).toBe(2428);
    expect(keepSoldTotals([catering], legacy, '2026-12-05')[0].options?.cateringDiscountPct).toBeUndefined();
  });

  it('never trusts a total or pct the request carries', () => {
    setAddOnConfig(CONFIG);
    const forged: Entry = { id: 'catering', quantity: 1, options: { tierId: 'tier-10', dishCodes: ['101'], soldTotal: 1, cateringDiscountPct: 10 } };
    expect(stampAddOnPrices<Entry>([forged], cwb, null, '2026-12-20')[0].options).toMatchObject({ soldTotal: 2428, cateringDiscountPct: 100 });
    const cleaned = validateAddOns([forged]);
    expect(cleaned[0].options?.soldTotal).toBeUndefined();
    expect(cleaned[0].options?.cateringDiscountPct).toBeUndefined();
  });

  it('calculatePricing prices an unstamped entry for the date and labels the discount', () => {
    setAddOnConfig(CONFIG);
    const live = calculatePricing(cwb, false, 4, 10, [catering], 0, 0, undefined, undefined, '2026-12-05');
    expect(live.addOnTotal).toBe(1821);
    expect(live.breakdown.find((b) => b.label.zh.startsWith('美食到會'))?.label.zh).toContain('75折');
    const stamped = stampAddOnPrices<Entry>([catering], cwb, null, '2026-12-05');
    // A stamped total wins even when the caller passes no date.
    expect(addOnEntryTotal(stamped[0])).toBe(1821);
    expect(calculatePricing(cwb, false, 4, 10, stamped, 0).addOnTotal).toBe(1821);
  });
});
