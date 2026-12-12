/**
 * REGRESSION TESTS — one block per real production incident.
 *
 * Each test encodes what actually went wrong on a live booking. If a
 * future change breaks one, the build fails before it can reach a
 * customer. Do not delete a case because it "looks redundant" — the two
 * outstanding-balance cases in particular look similar and are exact
 * opposites, and fixing one by breaking the other has happened twice.
 */

import { describe, it, expect } from 'vitest';
import {
  depositSettlementAmounts, heldDepositCredit, POINTS_PER_HKD, pointsToHkd, hkdToPoints,
  grossSubtotal, computeGrandTotal, netConsumption, displayBillTotal, discountedSubtotal,
  paidBase, surchargePaid, paidGateway, computeBalanceDue, isRefundEntry,
  amountOwed, hasOutstanding, isSettlementOverflow,
  commissionForBooking, commissionBase, depositDeductionsKept, estimatedKpayFee,
  adminDiscountAmount, initialAmountDue,
} from './bookingMoney';

describe('initialAmountDue — FPS must charge the same as KPay (#dZzBW1b6)', () => {
  const b = {
    pricing: { baseCharge: 4350, addOnTotal: 0, subtotal: 4350, securityDeposit: 2000, deposit: 6350 },
    pointsUsed: 4100, pointsDiscount: 41,
  };
  it('subtracts the points discount from the stored (pre-points) deposit', () => {
    expect(initialAmountDue(b)).toBe(6309);
  });
  it('a customer who pays initialAmountDue has nothing left beyond the deposit', () => {
    const paid = { ...b, payments: [{ amount: initialAmountDue(b) }] };
    expect(computeBalanceDue(paid)).toBe(0);
    expect(depositSettlementAmounts(paid).available).toBe(2000);
  });
  it('equals the deposit when no points are used and never goes negative', () => {
    expect(initialAmountDue({ pricing: { deposit: 3320 } })).toBe(3320);
    expect(initialAmountDue({ pricing: { deposit: 10 }, pointsDiscount: 50 })).toBe(0);
  });
});

describe('points conversion', () => {
  // A1 create route stored pointsDiscount = pointsUsed (1pt = $1), a 100x
  // error: a 1,500-point redemption showed as -HK$1,500 instead of -HK$15.
  it('converts at 100 points = HK$1', () => {
    expect(POINTS_PER_HKD).toBe(100);
    expect(pointsToHkd(1500)).toBe(15);
    expect(pointsToHkd(0)).toBe(0);
    expect(hkdToPoints(15)).toBe(1500);
  });

  it('round-trips', () => {
    expect(pointsToHkd(hkdToPoints(42))).toBe(42);
  });

  it('FLOORS redemption to whole dollars so nobody can redeem more than they hold', () => {
    expect(pointsToHkd(1550)).toBe(15);   // not 15.5
    expect(pointsToHkd(99)).toBe(0);
    expect(hkdToPoints(-5)).toBe(0);
  });
});

describe('subtotal convention', () => {
  // Root cause of years of pricing drift: pricing.subtotal had two live
  // conventions (pre-promo gross vs post-promo net). Gross is canonical.
  it('is GROSS, pre-promo: baseCharge + addOnTotal', () => {
    expect(grossSubtotal({ baseCharge: 3000, addOnTotal: 500 })).toBe(3500);
  });

  it('treats missing parts as zero rather than NaN', () => {
    expect(grossSubtotal(undefined)).toBe(0);
    expect(grossSubtotal({ baseCharge: 3000 })).toBe(3000);
  });
});

describe('grand total', () => {
  it('deducts promo AND points, then adds the refundable deposit', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 600,
      pointsDiscount: 15,
    };
    expect(computeGrandTotal(b)).toBe(3000 - 600 - 15 + 1000);
  });

  it('never lets discounts push the consumption total negative', () => {
    const b = {
      pricing: { baseCharge: 500, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 9999,
    };
    // Deposit still payable; consumption floors at 0, not -9499.
    expect(computeGrandTotal(b)).toBe(1000);
  });
});

describe('netConsumption — the loyalty-earning basis', () => {
  it('excludes the refundable deposit so points are not credited for it', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 500, securityDeposit: 1000 },
      promoDiscount: 600,
      pointsDiscount: 15,
    };
    expect(netConsumption(b)).toBe(3000 + 500 - 600 - 15);
    expect(computeGrandTotal(b)).toBe(netConsumption(b) + 1000);
  });

  it('floors at zero when discounts exceed consumption', () => {
    expect(netConsumption({
      pricing: { baseCharge: 100, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 500,
    })).toBe(0);
  });
});

describe('discountedSubtotal — the displayed 小計 (#nbWTrtyG)', () => {
  it('deducts the promo so a 小計 under a −優惠碼 line reads correctly', () => {
    expect(discountedSubtotal(1650, 150)).toBe(1500);
  });
  it('passes gross through when no promo', () => {
    expect(discountedSubtotal(1650, undefined)).toBe(1650);
  });
  it('floors at zero', () => {
    expect(discountedSubtotal(100, 500)).toBe(0);
  });
});

describe('display bill total (customer-facing 總計)', () => {
  // my-bookings folded points INTO the total (-> $1,900) while showing
  // pricing.deposit as 已付 (-> $3,400), so the two looked swapped and
  // disagreed with the payment page.
  it('EXCLUDES points so they can be shown as a separate redemption line', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 600,
      pointsDiscount: 15,
    };
    expect(displayBillTotal(b)).toBe(3400);
    // And it must NOT equal the canonical total when points are in play.
    expect(displayBillTotal(b)).not.toBe(computeGrandTotal(b));
  });

  it('equals the canonical total when no points were redeemed', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 600,
    };
    expect(displayBillTotal(b)).toBe(computeGrandTotal(b));
  });

  it('reconciles: 總計 − 已付現金 − 積分 = 0 on a fully settled booking', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      promoDiscount: 600,
      pointsDiscount: 15,
      payments: [{ amount: 3385 }],
    };
    expect(displayBillTotal(b) - paidBase(b) - (b.pointsDiscount || 0)).toBe(0);
    expect(computeBalanceDue(b)).toBe(0);
  });
});

describe('payments', () => {
  // "已付" showed pricing.deposit, which matched neither the credited
  // amount nor what KPay actually charged the customer's card.
  const booking = {
    pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
    promoDiscount: 600,
    pointsDiscount: 15,
    payments: [{ amount: 3385, cardSurcharge: 50.78 }],
  };

  it('credits only the base amount to the bill', () => {
    expect(paidBase(booking)).toBe(3385);
  });

  it('reports the gateway gross (base + card fee) for the customer', () => {
    expect(surchargePaid(booking)).toBe(50.78);
    expect(paidGateway(booking)).toBe(3435.78);
  });

  it('does not let the surcharge pay down the bill', () => {
    // Surcharge is KPay's fee, not revenue against the booking.
    expect(computeBalanceDue(booking)).toBe(0);
    expect(paidGateway(booking)).toBeGreaterThan(paidBase(booking));
  });

  it('sums multiple payments (deposit + balance top-up)', () => {
    const b = {
      pricing: { baseCharge: 10000, addOnTotal: 0, securityDeposit: 2000 },
      payments: [{ amount: 6000 }, { amount: 4000 }],
    };
    expect(paidBase(b)).toBe(10000);
    expect(computeBalanceDue(b)).toBe(2000);
  });
});

describe('amountOwed — the outstanding-balance card gate', () => {
  // These two cases are EXACT OPPOSITES. Fixing one by narrowing the gate
  // has broken the other twice in production. Both must stay green.

  it('#2qzYQOU4 — never-paid offline booking: stored balanceDue is 0 but money is owed', () => {
    // Customer sent an FPS transfer late; nothing recorded yet. balanceDue
    // is the balance AFTER the deposit, so it sits at 0 on a fresh booking.
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000, deposit: 4000 },
      balanceDue: 0,
      payments: [],
    };
    expect(computeBalanceDue(b)).toBe(4000);
    expect(amountOwed(b)).toBe(4000);
    expect(hasOutstanding(b)).toBe(true);   // card MUST show
    expect(isSettlementOverflow(b)).toBe(false);
  });

  it('#LSi5Z31A — settlement overflow: bill fully paid but deductions exceed the deposit', () => {
    // Deposit settled; $1,650 of deductions against a $1,000 deposit, so
    // $650 is owed and written to balanceDue. The original bill is fully
    // paid, so the OLD pre-settlement formula (grand total − paid) gave 0
    // — gating on that alone hid the card and the record button. Since
    // #iMp5qQYR the derived balance itself is settlement-aware.
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      balanceDue: 650,
      payments: [{ amount: 4000 }],
      depositRefund: { amount: 0, deductions: [{ label: '加時', amount: 1650 }], refundedAt: 'x' },
    };
    expect(computeBalanceDue(b)).toBe(650);
    expect(amountOwed(b)).toBe(650);
    expect(hasOutstanding(b)).toBe(true);   // card MUST show
    expect(isSettlementOverflow(b)).toBe(true);
  });

  it('#AZAyNn7d1r — admin top-up on a completed booking still surfaces', () => {
    const b = {
      pricing: { baseCharge: 4000, addOnTotal: 1000, securityDeposit: 1000 },
      balanceDue: 1000,
      payments: [{ amount: 5000 }],
    };
    expect(amountOwed(b)).toBe(1000);
    expect(hasOutstanding(b)).toBe(true);
  });

  it('stays hidden only when nothing at all is owed', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      balanceDue: 0,
      payments: [{ amount: 4000 }],
    };
    expect(amountOwed(b)).toBe(0);
    expect(hasOutstanding(b)).toBe(false);
  });

  it('takes the larger term when both point at money owed', () => {
    const b = {
      pricing: { baseCharge: 5000, addOnTotal: 0, securityDeposit: 1000 },
      balanceDue: 800,
      payments: [{ amount: 5500 }],
    };
    expect(computeBalanceDue(b)).toBe(500);
    expect(amountOwed(b)).toBe(800);
  });
});

describe('after deposit settlement — the deposit is no longer owed (#iMp5qQYR)', () => {
  // Customer paid $2,740 via KPay on a $3,639 bill ($2,639 rent + $1,000
  // deposit). Admin settled after the event with NO deductions: credit =
  // 2,740 − 2,639 = $101, refunded. Nothing is owed — the $899 the deposit
  // was short by was absorbed by the settlement. Yet every surface kept
  // showing 尚欠 $899, and settlementDebt blocked the customer.
  const settled = {
    pricing: { baseCharge: 2639, addOnTotal: 0, securityDeposit: 1000, deposit: 3639 },
    balanceDue: 0,
    payments: [{ amount: 2740 }],
    depositRefund: { amount: 101, deductions: [], refundedAt: 'x' },
  };

  it('BEFORE settlement the shortfall is still chased', () => {
    const b = { ...settled, depositRefund: null, balanceDue: 899 };
    expect(computeBalanceDue(b)).toBe(899);
    expect(amountOwed(b)).toBe(899);
  });

  it('AFTER settlement with no deductions nothing is owed and $101 was refundable', () => {
    expect(depositSettlementAmounts(settled).refund).toBe(101);
    expect(computeBalanceDue(settled)).toBe(0);
    expect(amountOwed(settled)).toBe(0);
    expect(hasOutstanding(settled)).toBe(false);
    expect(isSettlementOverflow(settled)).toBe(false);
  });

  it('a stale stored balanceDue left by an old pricing save does not resurrect the debt', () => {
    // The live record carried balanceDue 899 (written by the pre-fix
    // updateBookingPricing after the settlement). Post-settlement the
    // derived figure is authoritative.
    const b = { ...settled, balanceDue: 899 };
    expect(amountOwed(b)).toBe(0);
    expect(hasOutstanding(b)).toBe(false);
  });

  it('deductions beyond the credit become the amount owed', () => {
    const b = { ...settled, depositRefund: { amount: 0, deductions: [{ label: '清潔', amount: 300 }], refundedAt: 'x' } };
    expect(computeBalanceDue(b)).toBe(199);   // 300 − 101 credit
    expect(amountOwed(b)).toBe(199);
    expect(isSettlementOverflow(b)).toBe(true);
  });

  it('a post-settlement top-up (admin adds pax) is owed on top of the settled bill', () => {
    const b = { ...settled, pricing: { ...settled.pricing, baseCharge: 3000 } };
    expect(computeBalanceDue(b)).toBe(260);   // 3,000 consumption − 2,740 paid
    expect(amountOwed(b)).toBe(260);
  });

  it('a payment recorded after settlement clears the overflow', () => {
    const b = {
      ...settled,
      payments: [{ amount: 2740 }, { amount: 199 }],
      depositRefund: { amount: 0, deductions: [{ label: '清潔', amount: 300 }], refundedAt: 'x' },
    };
    expect(amountOwed(b)).toBe(0);
  });
});

describe('overpayment', () => {
  it('clamps to zero rather than showing a negative balance', () => {
    const b = {
      pricing: { baseCharge: 3000, addOnTotal: 0, securityDeposit: 1000 },
      payments: [{ amount: 5000 }],
    };
    expect(computeBalanceDue(b)).toBe(0);
    expect(amountOwed(b)).toBe(0);
  });
});

describe('commissionForBooking — broker rules (Finance Phase 2)', () => {
  const broker = {
    pricing: { baseCharge: 10000, addOnTotal: 3160, securityDeposit: 2000 },
  };

  it('行家 rule charges RENT ONLY — food/drinks exempt (Heidi 2026-09)', () => {
    expect(commissionForBooking(broker, { pct: 10, base: 'rent' })).toBe(1000);
  });

  it('platform rule (Reubird) charges the full consumption subtotal', () => {
    expect(commissionForBooking(broker, { pct: 10, base: 'total' })).toBe(1316);
  });

  it('per-booking negotiated override wins outright', () => {
    expect(commissionForBooking({ ...broker, commissionOverride: 888 }, { pct: 10, base: 'rent' })).toBe(888);
    expect(commissionForBooking({ ...broker, commissionOverride: 0 }, { pct: 10, base: 'rent' })).toBe(0);
  });

  it('no rule = no commission (Instagram customers are not brokers)', () => {
    expect(commissionForBooking(broker, undefined)).toBe(0);
  });

  it('deposit never enters the base', () => {
    expect(commissionForBooking({ pricing: { baseCharge: 0, addOnTotal: 0, securityDeposit: 2000 } }, { pct: 10, base: 'total' })).toBe(0);
  });

  // Heidi 2026-11-13: the 10% is of the whole bill the customer ends up
  // paying — 加時 / 罰款 taken out of the deposit count too.
  describe('加時/罰款 kept from the deposit count towards the base', () => {
    const settled = {
      ...broker,
      depositRefund: { amount: 800, deductions: [{ label: '加時', amount: 1000 }, { label: '清潔', amount: 200 }], refundedAt: null },
    };
    it('行家: rent + 加時/罰款', () => {
      expect(commissionBase(settled, 'rent')).toBe(11200);
      expect(commissionForBooking(settled, { pct: 10, base: 'rent' })).toBe(1120);
    });
    it('platform: full consumption + 加時/罰款', () => {
      expect(commissionBase(settled, 'total')).toBe(14360);
      expect(commissionForBooking(settled, { pct: 10, base: 'total' })).toBe(1436);
    });
    it('the refunded part of the deposit still never counts', () => {
      const refundedInFull = { ...broker, depositRefund: { amount: 2000, deductions: [], refundedAt: null } };
      expect(commissionForBooking(refundedInFull, { pct: 10, base: 'total' })).toBe(1316);
      expect(depositDeductionsKept(refundedInFull)).toBe(0);
      expect(depositDeductionsKept(broker)).toBe(0);
    });
    it('a manual amount still wins', () => {
      expect(commissionForBooking({ ...settled, commissionOverride: 1000 }, { pct: 10, base: 'total' })).toBe(1000);
    });
  });
});

describe('estimatedKpayFee', () => {
  it('estimates pct on KPay base amounts only (surcharge + FPS excluded)', () => {
    const b = {
      pricing: { baseCharge: 5000, addOnTotal: 0, securityDeposit: 1000 },
      payments: [
        { amount: 3000, cardSurcharge: 45, method: 'kpay' },
        { amount: 2000, method: 'fps' },
      ] as never,
    };
    expect(estimatedKpayFee(b, 1.5)).toBe(45);
    expect(estimatedKpayFee(b, 0)).toBe(0);
  });
});

describe('adminDiscountAmount (折扣優惠)', () => {
  const base = { pricing: { baseCharge: 4000, addOnTotal: 2000, deposit: 0, subtotal: 6000, securityDeposit: 2000 } };
  it('percent on whole bill', () => {
    const b = { ...base, adminDiscount: { type: 'percent' as const, value: 10, scope: 'all' as const } };
    expect(adminDiscountAmount(b)).toBe(600);
    expect(netConsumption(b)).toBe(5400);
  });
  it('percent on rent only ignores add-ons', () => {
    const b = { ...base, adminDiscount: { type: 'percent' as const, value: 10, scope: 'rent' as const } };
    expect(adminDiscountAmount(b)).toBe(400);
  });
  it('cash capped at its base', () => {
    const b = { ...base, adminDiscount: { type: 'cash' as const, value: 99999, scope: 'rent' as const } };
    expect(adminDiscountAmount(b)).toBe(4000);
  });
  it('stacks with promo and points in netConsumption', () => {
    const b = { ...base, promoDiscount: 500, pointsDiscount: 100, adminDiscount: { type: 'cash' as const, value: 400, scope: 'all' as const } };
    expect(netConsumption(b)).toBe(5000);
  });
  it('absent/null discount is a no-op', () => {
    expect(adminDiscountAmount(base)).toBe(0);
    expect(adminDiscountAmount({ ...base, adminDiscount: null })).toBe(0);
  });
});


describe('Paid addon cancellation becomes refundable credit', () => {
  const booking = { pricing: { baseCharge: 1740, addOnTotal: 828, securityDeposit: 1000 }, payments: [{ amount: 3958, cardSurcharge: 59.37 }] };
  it('includes the cancelled $390 without changing the contractual bill', () => {
    expect(depositSettlementAmounts(booking, 306)).toEqual({ available: 1390, refund: 1084, owed: 0 });
    expect(computeGrandTotal(booking)).toBe(3568);
  });
  it('balances the confirmed $696 deduction and $694 refund', () => {
    expect(depositSettlementAmounts(booking, 696)).toEqual({ available: 1390, refund: 694, owed: 0 });
  });
  it('counts overflow payments once when amending an existing settlement', () => {
    expect(depositSettlementAmounts({ ...booking, depositRefund: { amount: 0 } }, 1500)).toEqual({ available: 1390, refund: 0, owed: 110 });
  });
  it('never refunds unreceived money or gateway surcharges', () => {
    expect(depositSettlementAmounts({ ...booking, payments: [{ amount: 2000, cardSurcharge: 30 }] }, 100)).toEqual({ available: 0, refund: 0, owed: 668 });
  });
  it('ignores negative deductions and rounds currency cents', () => {
    expect(depositSettlementAmounts(booking, -100).refund).toBe(1390);
    expect(depositSettlementAmounts(booking, 0.1 + 0.2).refund).toBe(1389.7);
  });
});

describe('refunds are not part of what the customer paid (site review 2026-11-13 #7)', () => {
  const paid = {
    pricing: { baseCharge: 2000, addOnTotal: 0, securityDeposit: 1000 },
    payments: [{ amount: 3000, kind: 'initial' }],
  };
  it('a compensation refund leaves the balance and the owed amount at zero', () => {
    const refunded = { ...paid, payments: [...paid.payments, { amount: -300, kind: 'refund', isRefund: true }] };
    expect(paidBase(refunded)).toBe(3000);
    expect(computeBalanceDue(refunded)).toBe(0);
    expect(amountOwed(refunded)).toBe(0);
  });
  it('a legacy negative entry without the flag is a refund too', () => {
    expect(paidBase({ ...paid, payments: [...paid.payments, { amount: -300 }] })).toBe(3000);
    expect(isRefundEntry({ amount: -300 })).toBe(true);
    expect(isRefundEntry({ amount: 300 })).toBe(false);
  });
});

// #D8v6SymJ (2026-12-10): one adult added after full payment. The $185 owed
// must be chased in full; the deposit line must not show 2,000 − 185.
describe('heldDepositCredit — an unpaid 尾數 never comes out of the deposit before settlement', () => {
  const b = {
    pricing: { baseCharge: 4255, addOnTotal: 788, subtotal: 5043, securityDeposit: 2000, deposit: 7043 },
    payments: [{ amount: 6858 }],
  };
  it('shows the contractual deposit while the balance is still owed', () => {
    expect(heldDepositCredit(b)).toBe(2000);
    expect(amountOwed(b)).toBe(185);
    // Settlement arithmetic is unchanged: this is what a refund could be today.
    expect(depositSettlementAmounts(b).available).toBe(1815);
  });
  it('returns to the deposit once the balance is paid, and adds a genuine overpayment', () => {
    expect(heldDepositCredit({ ...b, payments: [{ amount: 6858 }, { amount: 185 }] })).toBe(2000);
    expect(heldDepositCredit({ ...b, payments: [{ amount: 7043 }, { amount: 390 }] })).toBe(2390);
    expect(heldDepositCredit({ ...b, payments: [] })).toBe(2000);
  });
  it('ignores refunds and card surcharges like paidBase does', () => {
    expect(heldDepositCredit({ ...b, payments: [{ amount: 7043, cardSurcharge: 105 }, { amount: -100, isRefund: true }] })).toBe(2000);
  });
});
