import { describe, it, expect } from 'vitest';
import { calculatePricing, peakSurchargeOverrideOf, adultEquivalent } from './pricing';
import { venues } from './venues';

// 特別日子附加費 per-head override (Heidi 2026-11-30): CS types the agreed
// $/位 in 後台新增預訂; the total follows the headcount. Legacy bookings
// keep their TOTAL override.
const venue = venues.find((v) => v.id === 'cwb') ?? venues[0];
const RULE = 50;
const peakRow = (p: ReturnType<typeof calculatePricing>) => p.breakdown.find((r) => r.label.zh.includes('特別日子附加費'));
const price = (guests: number, children: number, override: Parameters<typeof calculatePricing>[7]) =>
  calculatePricing(venue, false, 4, guests, [], children, RULE, override);

describe('peakSurchargeOverrideOf', () => {
  it('per-head wins over the legacy total', () => {
    expect(peakSurchargeOverrideOf({ peakSurchargePerHeadOverride: 20, peakSurchargeOverride: 999 })).toEqual({ perHead: 20 });
  });
  it('legacy total alone stays a number; nothing set = null', () => {
    expect(peakSurchargeOverrideOf({ peakSurchargeOverride: 123 })).toBe(123);
    expect(peakSurchargeOverrideOf({})).toBeNull();
    expect(peakSurchargeOverrideOf(null)).toBeNull();
    expect(peakSurchargeOverrideOf(undefined)).toBeNull();
    expect(peakSurchargeOverrideOf({ peakSurchargePerHeadOverride: null, peakSurchargeOverride: null })).toBeNull();
  });
  it('a negative per-head rate clamps to 0', () => {
    expect(peakSurchargeOverrideOf({ peakSurchargePerHeadOverride: -5 })).toEqual({ perHead: 0 });
  });
});

describe('calculatePricing with a per-head override', () => {
  const rule = price(10, 0, null);
  const none = calculatePricing(venue, false, 4, 10, [], 0, 0);

  it('rule applies when no override: 10 x $50 = 500', () => {
    expect(rule.baseCharge - none.baseCharge).toBe(500);
    expect(peakRow(rule)?.amount).toBe(500);
    expect(peakRow(rule)?.label.zh).not.toContain('已調整');
  });

  it('per-head $20 for 10 adults = $200, labelled as adjusted with the rate', () => {
    const p = price(10, 0, { perHead: 20 });
    expect(p.baseCharge - none.baseCharge).toBe(200);
    expect(peakRow(p)?.amount).toBe(200);
    expect(peakRow(p)?.label.zh).toContain('已調整');
    expect(peakRow(p)?.label.zh).toContain('x $20');
    expect(peakRow(p)?.label.en).toContain('x $20');
  });

  it('per-head 0 = waived: no surcharge row, base equals a non-peak day', () => {
    const p = price(10, 0, { perHead: 0 });
    expect(p.baseCharge).toBe(none.baseCharge);
    expect(peakRow(p)).toBeUndefined();
  });

  it('children count half, like the rule does', () => {
    const p = price(12, 4, { perHead: 20 });
    const expected = Math.round(20 * adultEquivalent(8, 4));
    expect(peakRow(p)?.amount).toBe(expected);
    expect(expected).toBeLessThan(20 * 12);
  });

  it('a headcount change re-derives the total at the agreed rate', () => {
    expect(peakRow(price(10, 0, { perHead: 20 }))?.amount).toBe(200);
    expect(peakRow(price(12, 0, { perHead: 20 }))?.amount).toBe(240);
  });

  it('legacy TOTAL override still replaces the amount outright', () => {
    const p = price(10, 0, 123);
    expect(peakRow(p)?.amount).toBe(123);
    expect(peakRow(p)?.label.zh).toBe('🎉 特別日子附加費（已調整）');
    expect(peakRow(price(12, 0, 123))?.amount).toBe(123);
  });

  it('a per-head override above the rule is honoured too', () => {
    expect(peakRow(price(10, 0, { perHead: 80 }))?.amount).toBe(800);
  });
});
