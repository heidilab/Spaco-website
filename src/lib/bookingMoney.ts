/**
 * SINGLE SOURCE OF TRUTH for every booking money rule.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * These formulas used to be re-typed inline in each page. The canonical
 * ones lived in finalizeBooking.ts, which imports firebase-admin, so
 * client pages physically could not import them and re-implemented them
 * by hand instead. Every copy then drifted independently, which is the
 * direct cause of a long run of production incidents:
 *
 *   #WIiQYL2I  duplicate/overstated payments
 *   #jMW2skDl  promo not rescaled when pax changed
 *   #hlJJh9K5  paidSoFar derived from stale balance, compounding errors
 *   #AZAyNn7d1r  completed booking with a balance and no pay button
 *   #2qzYQOU4  no way to record an offline payment (card keyed on balanceDue)
 *   #2p8F1WEp  per_pax promo frozen at the old pax count
 *   #LSi5Z31A  settlement overflow hidden (card keyed on unpaidTotal)
 *
 * RULES FOR CHANGING THIS FILE
 *   1. This module must stay PURE — no firebase, no network, no Date.now
 *      dependence in the exported math. That is what keeps it importable
 *      from both client components and server routes, and testable.
 *   2. Every exported function has regression tests in bookingMoney.test.ts
 *      named after the incident it prevents. `npm test` runs in the build.
 *      If you change a rule, a test must change with it — deliberately.
 *   3. Never re-implement any of these formulas inline somewhere else.
 *      Import from here instead.
 */

import { getBookingRules } from './bookingRules';

/** 100 loyalty points = HK$1 — the coded default; the live rate is
 *  預訂規則's pointsPerHkd (lib/bookingRules), read by the two helpers. */
export const POINTS_PER_HKD = 100;

/**
 * Convert a loyalty-point balance to its HK$ redemption value.
 * FLOORED — redemption is in whole dollars, so 1,550 pts redeems $15,
 * not $15.50. Do not "fix" this to round: the confirm page caps the
 * redemption slider with it, and rounding up would let a customer redeem
 * more than they hold.
 */
export function pointsToHkd(points: number): number {
  return Math.floor((points || 0) / getBookingRules().pointsPerHkd);
}

/** Convert HK$ to the number of points required. */
export function hkdToPoints(hkd: number): number {
  return Math.max(0, Math.floor(hkd || 0) * getBookingRules().pointsPerHkd);
}

// ── Shapes ─────────────────────────────────────────────────────────────
// Structural (not the full BookingRecord) so these work on partial data
// such as a checkout draft or an admin preview.

export interface MoneyPricing {
  baseCharge?: number;
  addOnTotal?: number;
  /** GROSS, pre-promo. Stored convention since the 2026-07 unification. */
  subtotal?: number;
  securityDeposit?: number;
  deposit?: number;
}

export interface MoneyBooking {
  pricing?: MoneyPricing;
  promoDiscount?: number;
  pointsDiscount?: number;
  balanceDue?: number;
  payments?: Array<{ amount?: number; cardSurcharge?: number; isRefund?: boolean; kind?: string }>;
  depositRefund?: unknown;
  adminDiscount?: {
    type: 'percent' | 'cash';
    value: number;
    scope: 'all' | 'rent';
    note?: string;
  } | null;
}

// ── Core totals ────────────────────────────────────────────────────────

/**
 * GROSS consumption subtotal, pre-promo: venue rental + add-ons.
 * Invariant: `pricing.subtotal === grossSubtotal(pricing)`.
 */
export function grossSubtotal(pricing?: MoneyPricing): number {
  return (pricing?.baseCharge || 0) + (pricing?.addOnTotal || 0);
}

/**
 * CANONICAL grand total — what the customer owes in money terms, with
 * BOTH promo and points already deducted, plus the refundable deposit.
 *
 * Use for balance math (what is still owed / has been paid). For the
 * customer-facing 總計 line use `displayBillTotal`, which deliberately
 * excludes points so they can be shown as a separate redemption row.
 */
export function computeGrandTotal(booking: MoneyBooking): number {
  return netConsumption(booking) + (booking.pricing?.securityDeposit || 0);
}

/**
 * Consumption net of both discounts, EXCLUDING the refundable deposit.
 *
 * This is the loyalty-earning basis: points are credited on what the
 * customer actually spent on the venue and add-ons, plus separately any
 * deposit that was forfeited as a deduction. Keep it distinct from
 * computeGrandTotal — mixing the two would credit points for a deposit
 * that gets refunded.
 */
export function netConsumption(booking: MoneyBooking): number {
  return Math.max(
    0,
    grossSubtotal(booking.pricing)
      - (booking.promoDiscount || 0)
      - (booking.pointsDiscount || 0)
      - adminDiscountAmount(booking),
  );
}

/**
 * Admin-granted per-booking discount (折扣優惠, Heidi 2026-09-15) —
 * percent or flat cash, scoped to the whole bill or the RENT portion
 * only (F&B add-ons keep full price on 'rent' deals). Deposit never
 * enters the base. Capped so the discount can't exceed its base.
 */
export function adminDiscountAmount(booking: MoneyBooking): number {
  const d = booking.adminDiscount;
  if (!d || !(d.value > 0)) return 0;
  const gross = grossSubtotal(booking.pricing);
  const base = d.scope === 'rent'
    ? Math.min(booking.pricing?.baseCharge || 0, gross)
    : gross;
  const amount = d.type === 'percent'
    ? Math.round(base * (Math.min(100, d.value) / 100))
    : Math.round(d.value);
  return Math.max(0, Math.min(amount, base));
}

/**
 * 小計 as displayed to people: AFTER the promo discount. Heidi's spec
 * (#nbWTrtyG): a 小計 line that sits below a −優惠碼 line must already
 * reflect the deduction — 場租 + 加購 − 優惠 = 小計. Takes the raw
 * numbers (not a booking) because email templates receive flat params.
 */
export function discountedSubtotal(grossSubtotal: number, promoDiscount?: number): number {
  return Math.max(0, (grossSubtotal || 0) - (promoDiscount || 0));
}

/**
 * Customer-facing 總計 — the full bill BEFORE points, matching the
 * payment page. Points are a redemption shown on their own line next to
 * cash paid, NOT folded into the total.
 *
 * Folding points in here made my-bookings read 總計 $1,900 / 已付 $3,400
 * on a points-redeemed booking, so the two looked swapped.
 */
export function displayBillTotal(booking: MoneyBooking): number {
  return (
    Math.max(0, grossSubtotal(booking.pricing) - (booking.promoDiscount || 0))
    + (booking.pricing?.securityDeposit || 0)
  );
}

/**
 * What the customer must transfer for the FIRST payment, on every rail.
 * `pricing.deposit` is stored BEFORE points (points only reduce the
 * upfront charge), so the amount due is deposit − pointsDiscount.
 *
 * KPay already charged this; the FPS page, the WhatsApp message and the
 * admin receipt approval used raw `pricing.deposit`, so FPS customers
 * paid in full while approval still deducted their points (#dZzBW1b6,
 * #jmSeFTvD — corrected 2026-10-18). Every surface must use this.
 */
export function initialAmountDue(booking: MoneyBooking): number {
  return Math.max(0, Math.round(((booking.pricing?.deposit || 0) - (booking.pointsDiscount || 0)) * 100) / 100);
}

// ── Payments ───────────────────────────────────────────────────────────

/**
 * Sum CREDITED to the booking. Excludes the card surcharge, which is a
 * pass-through of KPay's fee and never counts against the bill.
 * payments[] is the single source of truth for what has been paid — never
 * derive "paid" from (grandTotal − balanceDue), which compounds old
 * errors into new saves (#hlJJh9K5).
 */
export function paidBase(booking: MoneyBooking): number {
  // Refunds (money OUT, recorded as negative entries / isRefund) are not
  // part of what the customer paid towards the bill: counting them made
  // a compensated customer a debtor (site review 2026-11-13 #7). Finance
  // still nets them off through the payments list itself.
  return (booking.payments || []).reduce((s, p) => s + (isRefundEntry(p) ? 0 : (p.amount || 0)), 0);
}

/** A payments[] entry that is money going back to the customer. */
export function isRefundEntry(p: { amount?: number; isRefund?: boolean; kind?: string }): boolean {
  return p.isRefund === true || p.kind === 'refund' || (p.amount || 0) < 0;
}

/** Cumulative settlement entitlement, before any refund is paid out.
 * Paid add-ons removed from the bill become refundable credit (paid add-on cancellation).
 * Never change the contractual deposit or count gateway surcharges as credit.
 * Existing depositRefund.amount is a settlement record, not another payment.
 */
export function depositSettlementAmounts(booking: MoneyBooking, deductions = 0): {
  available: number; refund: number; owed: number;
} {
  const cents = (value: number) => Math.round(value * 100) / 100;
  const credit = cents(paidBase(booking) - netConsumption(booking));
  const charged = Math.max(0, cents(deductions));
  return {
    available: Math.max(0, credit),
    refund: Math.max(0, cents(credit - charged)),
    owed: Math.max(0, cents(charged - credit)),
  };
}

/**
 * What the customer has on deposit BEFORE 按金結算: the contractual
 * refundable deposit plus any genuine overpayment (paid add-on later
 * removed). An unpaid 尾數 is NOT netted off here — it is chased in full
 * (amountOwed) and the deposit is only touched at settlement, after the
 * event (Heidi 2026-12-10). depositSettlementAmounts stays the settlement
 * arithmetic (received − consumed), which is what a refund can really be.
 */
export function heldDepositCredit(booking: MoneyBooking): number {
  const deposit = Math.max(0, booking.pricing?.securityDeposit || 0);
  const overpaid = Math.max(0, paidBase(booking) - computeGrandTotal(booking));
  return Math.round((deposit + overpaid) * 100) / 100;
}

/** Total 1.5% card surcharge the customer paid on top of the bill. */
export function surchargePaid(booking: MoneyBooking): number {
  return (booking.payments || []).reduce((s, p) => s + (p.cardSurcharge || 0), 0);
}

/**
 * What the KPay / FPS gateway actually took from the customer — base plus
 * card surcharge. This is the figure that reconciles against their card
 * statement, so it is what 已付 must show them.
 */
export function paidGateway(booking: MoneyBooking): number {
  return Math.round((paidBase(booking) + surchargePaid(booking)) * 100) / 100;
}

// ── Deposit settlement state ───────────────────────────────────────────

/** True once admin has settled the deposit (按金結算): `depositRefund` is
 *  the settlement record (refund amount + deductions). */
export function isDepositSettled(booking: MoneyBooking): boolean {
  return !!booking.depositRefund;
}

/** Sum of the deductions recorded at settlement — 0 when unsettled or
 *  none. Negative / malformed entries are ignored, as in the settle UI. */
export function settledDeductionsTotal(booking: MoneyBooking): number {
  const record = booking.depositRefund as
    { deductions?: Array<{ amount?: number }> } | null | undefined;
  if (!record || !Array.isArray(record.deductions)) return 0;
  return record.deductions.reduce((s, d) => s + Math.max(0, d?.amount || 0), 0);
}

/**
 * Canonical balance still owed on the bill.
 *
 * BEFORE settlement: grand total (consumption + refundable deposit) −
 * credited payments. The deposit is still something to collect.
 *
 * AFTER settlement the deposit has been consumed and/or refunded, so it
 * is no longer collectable; what remains is settlement-derived —
 * deductions − (paid − net consumption), i.e. `depositSettlementAmounts().owed`.
 *
 * #iMp5qQYR (2026-11-15): customer paid $2,740 on a $3,639 bill (deposit
 * $1,000); admin settled with no deductions and refunded the $101 credit,
 * yet the pre-settlement formula kept reporting $899 owed — the deposit
 * shortfall the settlement had already absorbed. That phantom debt also
 * blocked the customer from booking again (settlementDebt).
 */
export function computeBalanceDue(booking: MoneyBooking): number {
  if (isDepositSettled(booking)) {
    return depositSettlementAmounts(booking, settledDeductionsTotal(booking)).owed;
  }
  return Math.max(0, computeGrandTotal(booking) - paidBase(booking));
}

// ── What admin must chase ──────────────────────────────────────────────

/**
 * The amount admin should collect, and the gate for showing the
 * outstanding-balance card (with its record-payment button and pay link).
 *
 * A booking can owe money in TWO INDEPENDENT ways, and the card must
 * appear for either:
 *
 *   1. The bill is not fully paid — a new or partially-paid booking.
 *      Captured by computeBalanceDue. An unpaid FPS booking has
 *      `balanceDue === 0` stored (that field is the balance AFTER the
 *      deposit, and nothing was recorded yet), so keying on the stored
 *      field alone hid the card entirely — #2qzYQOU4.
 *
 *   2. A charge was raised AFTER the bill was fully paid — deposit
 *      settlement overflow, or an admin add-on top-up. Settlement writes
 *      the excess to `balanceDue` while the original bill is settled, so
 *      computeBalanceDue is 0 and keying on it alone hid the card —
 *      #LSi5Z31A ($650 owed, nowhere to record it).
 *
 * Taking the max covers both BEFORE settlement. Do not narrow that again.
 *
 * AFTER settlement computeBalanceDue is itself settlement-derived: it
 * already carries the overflow (deductions beyond the credit) plus any
 * later top-up or payment, and every post-settlement write path stores
 * `balanceDue` from it. A stored value that disagrees is stale —
 * #iMp5qQYR carried balanceDue 899 left behind by a pre-fix pricing save
 * — so it must not win, or the customer stays blocked and gets debt
 * reminder emails for money nobody owes.
 */
export function amountOwed(booking: MoneyBooking): number {
  if (isDepositSettled(booking)) return computeBalanceDue(booking);
  return Math.max(computeBalanceDue(booking), booking.balanceDue ?? 0);
}

/** True when the outstanding-balance card should be shown. */
export function hasOutstanding(booking: MoneyBooking): boolean {
  return amountOwed(booking) > 0;
}

/**
 * True when the money owed came from settling the deposit (deductions
 * exceeded it) rather than from an unpaid bill — the card explains the
 * charge differently in that case.
 */
export function isSettlementOverflow(booking: MoneyBooking): boolean {
  return isDepositSettled(booking) && amountOwed(booking) > 0;
}

// ── Broker / platform commission (Finance Phase 2) ─────────────────────

export interface CommissionRuleShape {
  /** Percent, e.g. 10 = 10%. */
  pct: number;
  /** 'rent' = venue rental only (行家 rule — food & drinks excluded);
   *  'total' = full consumption subtotal (Reubird-style platforms). */
  base: 'rent' | 'total';
}

/**
 * 加時/罰款 kept out of the deposit at settlement — the deductions staff
 * entered (overtime, damage, cleaning…). 0 until the booking is settled.
 */
export function depositDeductionsKept(booking: MoneyBooking): number {
  const r = booking.depositRefund as { deductions?: Array<{ amount?: number }> } | null | undefined;
  return (r?.deductions || []).reduce((s, d) => s + Math.max(0, d.amount || 0), 0);
}

/**
 * The amount a channel's percentage is taken of.
 *
 * Heidi 2026-11-13: commission is on the WHOLE bill the customer ends up
 * paying — including what was charged on top after the event (加時,
 * 罰款, taken out of the deposit) — not just the bill as booked. So both
 * bases add the deposit deductions kept:
 *   'rent'  (行家)   rent − discounts + 加時/罰款   (food & drinks exempt)
 *   'total' (平台)   consumption − discounts + 加時/罰款
 * The refundable part of the deposit never counts; neither does the card
 * surcharge (a fee pass-through, not spend).
 */
export function commissionBase(booking: MoneyBooking, base: 'rent' | 'total'): number {
  const extras = depositDeductionsKept(booking);
  // A rent-scoped 折扣優惠 reduces the rent the broker is paid on (review #23).
  const rentDiscount = booking.adminDiscount?.scope === 'rent' ? adminDiscountAmount(booking) : 0;
  const core = base === 'rent'
    ? Math.max(0, (booking.pricing?.baseCharge || 0) - (booking.promoDiscount || 0) - (booking.pointsDiscount || 0) - rentDiscount)
    : netConsumption(booking);
  return Math.round((core + extras) * 100) / 100;
}

/**
 * Commission owed on a booking under a channel rule, in HK$.
 *
 * Heidi's rules (2026-09): default 10%; 行家 (agent) commission is
 * charged on the RENT ONLY — food/drinks add-ons are exempt; every
 * booking may carry a negotiated override (booking.commissionOverride)
 * which wins outright. The base is `commissionBase` (bill incl. 加時/罰款).
 */
export function commissionForBooking(
  booking: MoneyBooking & { commissionOverride?: number },
  rule: CommissionRuleShape | undefined,
): number {
  if (typeof booking.commissionOverride === 'number') {
    return Math.max(0, booking.commissionOverride);
  }
  if (!rule || rule.pct <= 0) return 0;
  return Math.round(commissionBase(booking, rule.base) * (rule.pct / 100) * 100) / 100;
}

/**
 * Estimated gateway fee for KPay-collected payments (Phase 2). KPay's
 * cut is settled precisely at month-close via statement upload; until
 * then estimate pct × base amount for every kpay payment. The customer
 * card surcharge is EXCLUDED from the base — it already offsets fees.
 */
export function estimatedKpayFee(booking: MoneyBooking, pct: number): number {
  if (!pct || pct <= 0) return 0;
  const kpayPaid = (booking.payments || []) 
    .filter((p) => (p as { method?: string }).method === 'kpay')
    .reduce((s, p) => s + (p.amount || 0), 0);
  return Math.round(kpayPaid * (pct / 100) * 100) / 100;
}


/**
 * Distribute a monthly profit figure across split parties (Phase 3
 * month close). Amounts keep the raw ×% precision — her Financial
 * Master carries unrounded figures like 7243.1725 forward.
 */
export function splitAmounts(
  profit: number,
  splits: Array<{ name: string; pct: number }>,
): Array<{ name: string; pct: number; amount: number }> {
  return splits.map((s) => ({ ...s, amount: profit * (s.pct / 100) }));
}
