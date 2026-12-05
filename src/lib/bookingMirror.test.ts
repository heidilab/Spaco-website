// Booking mirror (2026-11-28): layout detection, band reading and planning
// against a grid shaped like her (TST)2026-2027 NOV-2026 sheet.
import { describe, it, expect } from 'vitest';
import {
  detectBookingLayout, analyzeBand, planBookingMirror, bookingBlock, sameCell, paymentLabel, toMirrorBooking,
  type MirrorBooking, type MirrorOp,
} from './bookingMirror';
import { excelDateSerial } from './receiptExtract';

const COLS = 'ABCDEFGHIJKLMNOPQRSTUV'.split('');
type Line = Partial<Record<string, string | number>>;

/** Build a used-range grid (A1:V{n}) from sparse lines. `f` = formulas. */
function grid(lines: Record<number, { v?: Line; f?: Line }>, rows: number) {
  const values: unknown[][] = []; const formulas: unknown[][] = [];
  for (let r = 1; r <= rows; r++) {
    const l = lines[r] || {};
    values.push(COLS.map((c) => l.v?.[c] ?? (l.f?.[c] !== undefined ? 0 : '')));
    formulas.push(COLS.map((c) => l.f?.[c] ?? l.v?.[c] ?? ''));
  }
  return { values, formulas, origin: { startCol: 'A', startRow: 1 } };
}

const HEADER = {
  2: { v: { A: 'CR', Q: 'DR', S: 'Source', T: 'Returned Deposit', U: 'Remarks' } },
  3: { v: { A: 'Booking Details', Q: 'Expenses' } },
  4: { v: { D: 'Sales', M: 'Transaction' } },
  5: { v: { A: 'Date', B: 'Time', C: 'ppl', D: 'Rent', E: 'Shisha', F: 'BBQ', G: '到會', H: 'Drinks', I: '會員積分優惠', J: '信用卡手續費', K: '加時/罰款', L: 'Total ', M: 'Date', N: 'Payment Methods', O: 'Amount', P: 'Total', Q: 'Vendor', R: 'Amount', V: 'SPACO ID' } },
};
const sumL = (r: number) => ({ f: { L: `=SUM(D${r}:K${r})` } });
const TAIL = (totalRow: number) => ({
  [totalRow - 1]: { v: { Q: 'Rent', R: 26000 }, f: { L: `=SUM(D${totalRow - 1}:K${totalRow - 1})` } },
  [totalRow]: { v: { Q: 'Total Expenses:  ' }, f: { D: `=SUM(D6:D${totalRow - 1})`, R: `=SUM(R6:R${totalRow - 1})` } },
  [totalRow + 1]: { v: { K: 'Total Sales Amount :' }, f: { L: `=SUM(L6:L${totalRow - 1})` } },
});

function blankBand(from: number, to: number) {
  const o: Record<number, { f: Line }> = {};
  for (let r = from; r <= to; r++) o[r] = sumL(r);
  return o;
}

const d = (ymd: string) => excelDateSerial(ymd)!;

const bk = (over: Partial<MirrorBooking> & { id: string; date: string; startTime: string }): MirrorBooking => ({
  time: `${over.startTime}-23:00`, ppl: 12,
  cats: { rent: 3480, bbq: 0, shisha: 0, cater: 0, drinks: 0, extPenalty: 0 },
  memberDiscount: 0, cardFee: 0,
  txs: [{ date: over.date, method: 'fps', amount: 3480 }], dr: [],
  source: 'IG', returnedDeposit: null, remarks: '',
  ...over,
});

describe('detectBookingLayout', () => {
  it('maps her TST header (Shisha before BBQ) and the banner columns', () => {
    const g = grid({ ...HEADER }, 6);
    const l = detectBookingLayout(g.values, g.origin)!;
    expect(l).toMatchObject({ headerRow: 5, date: 'A', time: 'B', ppl: 'C', rent: 'D', shisha: 'E', bbq: 'F', cater: 'G', drinks: 'H', memberDiscount: 'I', cardFee: 'J', extPenalty: 'K', total: 'L', txDate: 'M', txMethod: 'N', txAmount: 'O', txTotal: 'P', vendor: 'Q', amount: 'R', source: 'S', returnedDeposit: 'T', remarks: 'U', id: 'V' });
  });
  it('maps the CWB order (BBQ/ Hotpot before Shisha)', () => {
    const g = grid({ ...HEADER, 5: { v: { ...HEADER[5].v, E: 'BBQ/ Hotpot', F: 'Shisha' } } }, 6);
    const l = detectBookingLayout(g.values, g.origin)!;
    expect(l.bbq).toBe('E'); expect(l.shisha).toBe('F');
  });
  it('returns null without a Time | ppl header', () => {
    expect(detectBookingLayout([['Date', 'Vendor', 'Amount']])).toBeNull();
  });
});

describe('analyzeBand', () => {
  it('reads owned / hand / continuation / expense / blank lines and finds Total Expenses', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 4480, P: 4480, S: 'IG' }, f: { L: '=SUM(D6:K6)' } },
      7: { v: { A: d('2026-11-13'), B: '20:00-01:00', C: 7, D: 2030, M: d('2026-11-13'), N: 'Kpay', O: 2740, Q: 'Kpay', V: 'bk-owned' }, f: { L: '=SUM(D7:K7)', P: '=SUM(O7:O8)' } },
      8: { v: { M: d('2026-11-14'), N: 'Kpay', O: 500 } }, // L merged into row 7 — no formula of its own
      ...blankBand(9, 30),
      31: { v: { A: d('2026-11-26'), Q: "Yau's", R: 1552, U: '飲品', V: 'exp1' }, f: { L: '=SUM(D31:K31)' } },
      ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const band = analyzeBand(g.values, g.formulas, g.origin, layout);
    expect(band.totalRow).toBe(33);
    const kinds = Object.fromEntries(band.rows.map((r) => [r.row, r.kind]));
    expect(kinds[6]).toBe('hand'); expect(kinds[7]).toBe('owned'); expect(kinds[8]).toBe('cont');
    expect(kinds[9]).toBe('blank'); expect(kinds[30]).toBe('blank'); expect(kinds[31]).toBe('expense'); expect(kinds[32]).toBe('expense');
    expect(band.rows.find((r) => r.row === 7)).toMatchObject({ id: 'bk-owned', span: 2, time: '20:00-01:00' });
    expect(band.rows.find((r) => r.row === 6)).toMatchObject({ span: 1, dateSerial: d('2026-11-06') });
  });
  it('a second payment line under a P typed as a number still belongs to the booking', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 1000, P: 3480 }, f: { L: '=SUM(D6:K6)' } },
      7: { v: { M: d('2026-11-01'), N: 'FPS', O: 2480 }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 10), ...TAIL(12),
    }, 14);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const band = analyzeBand(g.values, g.formulas, g.origin, layout);
    expect(band.rows.find((r) => r.row === 6)).toMatchObject({ kind: 'hand', span: 2 });
    expect(band.rows.find((r) => r.row === 7)?.kind).toBe('cont');
  });
});

const ofKind = (ops: MirrorOp[], op: MirrorOp['op']) => ops.filter((o) => o.op === op);

describe('planBookingMirror', () => {
  const fresh = () => grid({ ...HEADER, ...blankBand(6, 30), ...TAIL(33) }, 35);

  it('lays bookings out top-down in date order, one line per payment, merged per column', () => {
    const g = fresh();
    const layout = detectBookingLayout(g.values, g.origin)!;
    const two = bk({ id: 'B2', date: '2026-11-13', startTime: '20:00', txs: [{ date: '2026-11-01', method: 'kpay', amount: 1000 }, { date: '2026-11-13', method: 'kpay', amount: 1740 }], dr: [{ vendor: 'Kpay', amount: 41.1 }], cardFee: 41.1 });
    const one = bk({ id: 'B1', date: '2026-11-06', startTime: '18:00' });
    const plan = planBookingMirror({ ...g, layout, bookings: [two, one] });
    expect(plan.error).toBeUndefined();
    expect(plan.placed.map((p) => [p.id, p.row, p.span])).toEqual([['B1', 6, 1], ['B2', 7, 2]]);
    expect(plan.insertedRows).toBe(0);
    const writes = ofKind(plan.ops, 'write') as Extract<MirrorOp, { op: 'write' }>[];
    expect(writes.map((w) => w.address)).toEqual(['A6:V6', 'A7:V8']);
    const b1 = writes[0].formulas[0];
    expect(b1[0]).toBe(d('2026-11-06')); expect(b1[1]).toBe('18:00-23:00'); expect(b1[2]).toBe(12); expect(b1[3]).toBe(3480);
    expect(b1[11]).toBe('=SUM(D6:K6)'); expect(b1[12]).toBe(d('2026-11-06')); expect(b1[13]).toBe('FPS'); expect(b1[14]).toBe(3480); expect(b1[15]).toBe(3480);
    expect(b1[18]).toBe('IG'); expect(b1[21]).toBe('B1');
    const b2 = writes[1].formulas;
    expect(b2[0][15]).toBe('=SUM(O7:O8)'); expect(b2[0][13]).toBe('Kpay'); expect(b2[1][13]).toBe('Kpay'); expect(b2[1][14]).toBe(1740);
    expect(b2[0][16]).toBe('Kpay'); expect(b2[0][17]).toBe(41.1); expect(b2[0][9]).toBe(41.1);
    expect(b2[1][11]).toBe(''); expect(b2[1][21]).toBe(''); // L is merged down the block: formula on the top line only
    const merges = ofKind(plan.ops, 'merge') as Extract<MirrorOp, { op: 'merge' }>[];
    expect(merges.map((m) => m.range)).toEqual(expect.arrayContaining(['A7:A8', 'L7:L8', 'P7:P8', 'Q7:Q8', 'S7:S8', 'U7:U8']));
    expect(merges.some((m) => m.range.startsWith('M') || m.range.startsWith('O'))).toBe(false);
    // unmerge precedes each write
    expect(plan.ops.findIndex((o) => o.op === 'unmerge')).toBeLessThan(plan.ops.findIndex((o) => o.op === 'write'));
  });

  it('takes over a hand-typed line with the same date + start time, leaves other hand lines alone and reports them', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 3480, P: 3480, S: 'IG', U: 'VIP' }, f: { L: '=SUM(D6:K6)' } },
      7: { v: { A: d('2026-11-09'), B: '12:00-17:00', C: 5, D: 1450, M: d('2026-11-01'), N: 'FPS', O: 1450, P: 1450 }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const site = bk({ id: 'B1', date: '2026-11-06', startTime: '18:00' });
    const later = bk({ id: 'B3', date: '2026-11-20', startTime: '19:00' });
    const plan = planBookingMirror({ ...g, layout, bookings: [site, later] });
    expect(plan.unmatchedHand).toEqual([{ row: 7, date: '2026-11-09', time: '12:00-17:00' }]);
    expect(plan.placed).toEqual([{ id: 'B1', row: 6, span: 1, changed: true }, { id: 'B3', row: 8, span: 1, changed: true }]);
    const writes = ofKind(plan.ops, 'write') as Extract<MirrorOp, { op: 'write' }>[];
    expect(writes.map((w) => w.address)).toEqual(['A6:V6', 'A8:V8']);
    expect(writes[0].formulas[0][21]).toBe('B1');
    expect(writes[0].formulas[0][20]).toBe('VIP'); // her remark kept when the site has none
    expect(ofKind(plan.ops, 'clear')).toHaveLength(0);
    expect(plan.ops.some((o) => 'range' in o && /7:/.test(o.range) || ('address' in o && o.address.includes('7')))).toBe(false);
  });

  it('takes over a hand-typed line whose start time is near the site booking (灣仔 11-15: 18:15 typed, 18:00 on the site)', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-15'), B: '18:15-22:15', C: 11, D: 2200, M: d('2026-10-05'), N: 'FPS', O: 3475, P: 3475, S: 'reubird' }, f: { L: '=SUM(D6:K6)' } },
      ...blankBand(7, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const plan = planBookingMirror({ ...g, layout, bookings: [bk({ id: 'B1', date: '2026-11-15', startTime: '18:00' })] });
    expect(plan.unmatchedHand).toEqual([]);
    expect(plan.placed).toEqual([{ id: 'B1', row: 6, span: 1, changed: true }]);
    expect((ofKind(plan.ops, 'write') as Extract<MirrorOp, { op: 'write' }>[]).map((w) => w.address)).toEqual(['A6:V6']);
  });

  it('leaves near-time hand lines alone when the match is ambiguous (two hand lines or two bookings that day)', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-15'), B: '18:15-22:15', C: 11, D: 2200 }, f: { L: '=SUM(D6:K6)' } },
      7: { v: { A: d('2026-11-15'), B: '19:00-23:00', C: 4, D: 1000 }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const plan = planBookingMirror({ ...g, layout, bookings: [bk({ id: 'B1', date: '2026-11-15', startTime: '18:00' })] });
    expect(plan.unmatchedHand.map((h) => h.row)).toEqual([6, 7]);
    expect(plan.placed).toEqual([{ id: 'B1', row: 8, span: 1, changed: true }]);
    // A hand line hours away is never a match.
    const far = planBookingMirror({ ...g, layout, bookings: [bk({ id: 'B9', date: '2026-11-15', startTime: '12:00' })] });
    expect(far.unmatchedHand.map((h) => h.row)).toEqual([6, 7]);
  });

  it('is a no-op when the sheet already shows the bookings', () => {
    const g = fresh();
    const layout = detectBookingLayout(g.values, g.origin)!;
    const b = bk({ id: 'B1', date: '2026-11-06', startTime: '18:00', remarks: '「訂金」' });
    const first = planBookingMirror({ ...g, layout, bookings: [b] });
    const w = ofKind(first.ops, 'write')[0] as Extract<MirrorOp, { op: 'write' }>;
    // Apply the write to the grid the way Graph would echo it back.
    for (let k = 0; k < 22; k++) { const v = w.formulas[0][k]; g.formulas[5][k] = v; g.values[5][k] = typeof v === 'string' && v.startsWith('=') ? 3480 : v; }
    const again = planBookingMirror({ ...g, layout, bookings: [b] });
    expect(again.ops).toEqual([]);
    expect(again.placed[0].changed).toBe(false);
  });

  it('is a no-op for a two-line booking once Excel has merged its columns (lower L / P / Q cells come back blank)', () => {
    const g = fresh();
    const layout = detectBookingLayout(g.values, g.origin)!;
    const two = bk({ id: 'B2', date: '2026-11-13', startTime: '20:00', txs: [{ date: '2026-11-01', method: 'kpay', amount: 1000 }, { date: '2026-11-13', method: 'kpay', amount: 2480 }], dr: [{ vendor: 'Kpay (est.)', amount: 52.2 }] });
    const first = planBookingMirror({ ...g, layout, bookings: [two] });
    const w = ofKind(first.ops, 'write')[0] as Extract<MirrorOp, { op: 'write' }>;
    expect(w.address).toBe('A6:V7');
    const merged = new Set((ofKind(first.ops, 'merge') as Extract<MirrorOp, { op: 'merge' }>[]).map((m) => m.range[0]));
    for (let i = 0; i < 2; i++) for (let k = 0; k < 22; k++) {
      // Graph echoes a merged column's lower cells as '' — only the top cell keeps its value/formula.
      const v = i > 0 && merged.has(COLS[k]) ? '' : w.formulas[i][k];
      g.formulas[5 + i][k] = v; g.values[5 + i][k] = typeof v === 'string' && v.startsWith('=') ? 3480 : v;
    }
    const again = planBookingMirror({ ...g, layout, bookings: [two] });
    expect(again.placed[0].changed).toBe(false);
    expect(again.ops).toEqual([]);
  });

  it('clears a booking that left the month and restores the Total formula on its lines', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 1000, Q: 'Kpay', R: 15, V: 'GONE' }, f: { L: '=SUM(D6:K6)', P: '=SUM(O6:O7)' } },
      7: { v: { M: d('2026-11-01'), N: 'Kpay', O: 2480 }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const plan = planBookingMirror({ ...g, layout, bookings: [] });
    expect(plan.ops).toEqual([
      { op: 'unmerge', range: 'A6:V7' }, { op: 'clear', range: 'A6:V7' },
      { op: 'write', address: 'L6', formulas: [['=SUM(D6:K6)']] }, { op: 'write', address: 'L7', formulas: [['=SUM(D7:K7)']] },
    ]);
  });

  it('grows a booking in place by inserting a line when the next line is taken', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 1000, P: 1000, S: 'IG', V: 'B1' }, f: { L: '=SUM(D6:K6)' } },
      7: { v: { A: d('2026-11-07'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-11-07'), N: 'FPS', O: 3480, P: 3480, S: 'IG', V: 'B2' }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const b1 = bk({ id: 'B1', date: '2026-11-06', startTime: '18:00', txs: [{ date: '2026-10-15', method: 'fps', amount: 1000 }, { date: '2026-11-05', method: 'fps', amount: 2480 }] });
    const b2 = bk({ id: 'B2', date: '2026-11-07', startTime: '18:00', txs: [{ date: '2026-11-07', method: 'fps', amount: 3480 }] });
    const plan = planBookingMirror({ ...g, layout, bookings: [b1, b2] });
    // B1 keeps line 6 and gets a new line 7; B2 slides to 8 untouched.
    expect(plan.ops[0]).toEqual({ op: 'insertRows', at: 7, count: 1 });
    expect(plan.placed).toEqual([{ id: 'B1', row: 6, span: 2, changed: true }, { id: 'B2', row: 8, span: 1, changed: false }]);
    expect(ofKind(plan.ops, 'clear')).toHaveLength(0);
    const writes = ofKind(plan.ops, 'write') as Extract<MirrorOp, { op: 'write' }>[];
    expect(writes.map((w) => w.address)).toEqual(['A6:V7']);
    expect(writes[0].formulas[0][15]).toBe('=SUM(O6:O7)');
  });

  it('shrinks a booking in place and clears the line it no longer needs', () => {
    const g = grid({
      ...HEADER,
      6: { v: { A: d('2026-11-06'), B: '18:00-23:00', C: 12, D: 3480, M: d('2026-10-15'), N: 'FPS', O: 1000, S: 'IG', V: 'B1' }, f: { L: '=SUM(D6:K6)', P: '=SUM(O6:O7)' } },
      7: { v: { M: d('2026-11-01'), N: 'FPS', O: 2480 }, f: { L: '=SUM(D7:K7)' } },
      ...blankBand(8, 30), ...TAIL(33),
    }, 35);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const plan = planBookingMirror({ ...g, layout, bookings: [bk({ id: 'B1', date: '2026-11-06', startTime: '18:00' })] });
    expect(plan.placed).toEqual([{ id: 'B1', row: 6, span: 1, changed: true }]);
    expect(plan.ops.slice(0, 3)).toEqual([{ op: 'unmerge', range: 'A6:V7' }, { op: 'clear', range: 'A7:V7' }, { op: 'write', address: 'L7', formulas: [['=SUM(D7:K7)']] }]);
    expect(plan.ops.some((o) => o.op === 'write' && o.address === 'A6:V6')).toBe(true);
  });

  it('skips receipt / expense lines inside the band and inserts rows when the band is full', () => {
    const g = grid({
      ...HEADER,
      ...blankBand(6, 7),
      8: { v: { A: d('2026-11-17'), Q: 'CoCo', R: 237.6, V: 'exp1' }, f: { L: '=SUM(D8:K8)' } },
      9: sumL(9),
      10: { v: { Q: 'Rent', R: 35000 }, f: { L: '=SUM(D10:K10)' } },
      11: { v: { Q: 'Total Expenses:  ' }, f: { R: '=SUM(R6:R10)' } },
    }, 12);
    const layout = detectBookingLayout(g.values, g.origin)!;
    const bs = [
      bk({ id: 'B1', date: '2026-11-01', startTime: '10:00' }),
      bk({ id: 'B2', date: '2026-11-02', startTime: '10:00', txs: [{ date: '2026-11-01', method: 'fps', amount: 1 }, { date: '2026-11-02', method: 'fps', amount: 2 }] }),
      bk({ id: 'B3', date: '2026-11-03', startTime: '10:00' }),
      bk({ id: 'B4', date: '2026-11-04', startTime: '10:00' }),
    ];
    const plan = planBookingMirror({ ...g, layout, bookings: bs });
    // B1 → 6. B2 (2 lines) starts on the one free line 7 and gets a line
    // inserted before the receipt (8). B3 takes the free line 9 (→ 10 after
    // the insert). B4 finds nothing free: a line is inserted before Rent.
    expect(plan.ops.slice(0, 2)).toEqual([{ op: 'insertRows', at: 10, count: 1 }, { op: 'insertRows', at: 8, count: 1 }]);
    expect(plan.placed.map((p) => [p.id, p.row, p.span])).toEqual([['B1', 6, 1], ['B2', 7, 2], ['B3', 10, 1], ['B4', 11, 1]]);
    expect(plan.insertedRows).toBe(2);
  });

  it('fails clearly when the sheet has no Total Expenses line', () => {
    const g = grid({ ...HEADER, ...blankBand(6, 10) }, 10);
    const layout = detectBookingLayout(g.values, g.origin)!;
    expect(planBookingMirror({ ...g, layout, bookings: [] }).error).toMatch(/Total Expenses/);
  });
});

describe('cells', () => {
  it('sameCell: blanks, numbers as text, formulas ignoring spaces/case', () => {
    expect(sameCell('', '')).toBe(true); expect(sameCell(0, '')).toBe(true); expect(sameCell('', 0)).toBe(true);
    expect(sameCell('3480', 3480)).toBe(true); expect(sameCell(3480.001, 3480)).toBe(true); expect(sameCell(3481, 3480)).toBe(false);
    expect(sameCell('=sum(D6:K6)', '=SUM(D6:K6)')).toBe(true); expect(sameCell(3480, '=SUM(D6:K6)')).toBe(false);
    expect(sameCell(' IG ', 'IG')).toBe(true);
  });
  it('paymentLabel uses her spelling', () => {
    expect(paymentLabel('kpay')).toBe('Kpay'); expect(paymentLabel('bank')).toBe('FPS'); expect(paymentLabel('退款(kpay)')).toBe('退款(Kpay)');
  });
  it('bookingBlock leaves the discount negative and blanks zero categories', () => {
    const layout = detectBookingLayout(grid(HEADER, 6).values)!;
    const b = bk({ id: 'X', date: '2026-11-06', startTime: '18:00', memberDiscount: -200, cats: { rent: 2900, bbq: 1200, shisha: 0, cater: 0, drinks: 0, extPenalty: 0 } });
    const [line] = bookingBlock(b, 6, layout, 'V');
    expect(line[3]).toBe(2900); expect(line[5]).toBe(1200); expect(line[4]).toBe(''); expect(line[8]).toBe(-200);
  });
  it('toMirrorBooking builds DR lines, source and remarks', () => {
    const m = toMirrorBooking(
      { id: 'b1', date: '2026-11-06', startTime: '18:00', endTime: '23:00', guestCount: 10, adultCount: 8, childCount: 2, marketingChannel: 'instagram', promoDiscount: 100, depositRefund: { amount: 1000 }, payments: [{ note: '訂金' }] },
      { cats: { rent: 2900, bbq: 0, shisha: 0, cater: 0, drinks: 0, extPenalty: 0 }, txs: [{ date: '2026-11-01', method: 'kpay', amount: 2900, surcharge: 43.5 }], commission: 0, adminDiscount: 50 },
      { channelLabel: (id) => (id === 'instagram' ? 'IG' : ''), commissionRule: () => undefined, kpayFee: () => ({ fee: 54.8, allActual: false }) },
    );
    expect(m.ppl).toBe(9); expect(m.time).toBe('18:00-23:00'); expect(m.memberDiscount).toBe(-100); expect(m.cardFee).toBe(43.5);
    expect(m.dr).toEqual([{ vendor: 'Kpay (est.)', amount: 54.8 }, { vendor: '折扣優惠', amount: 50 }]);
    expect(m.txs).toEqual([{ date: '2026-11-01', method: 'kpay', amount: 2943.5 }]); // gross received, surcharge included
    expect(m.source).toBe('IG'); expect(m.returnedDeposit).toBe(1000);
    expect(m.remarks).toBe('8A+2C 「訂金」 優惠碼 -100');
  });
});
