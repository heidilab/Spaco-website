// Booking mirror (2026-11-28): the site is the source of truth for bookings
// and their payments; each branch's Financial Master month sheet is a
// MIRROR of it. This module plans what to write on one month sheet given
// the sheet's current contents and the month's bookings.
//
// Her month sheets (CWB / TST / TST Hart / SW / WC 2026-2027, verified
// against the real workbooks 2026-11-28):
//   row 5 header: A Date | B Time | C ppl | D Rent | E/F BBQ·Shisha (order
//   differs per branch) | G 到會 | H Drinks | I 會員積分優惠 | J 信用卡手續費 |
//   K 加時/罰款 | L Total (=SUM(D:K)) | M Date | N Payment Methods | O Amount |
//   P Total (=SUM(O7:O8) when a booking has two payments) | Q Vendor |
//   R Amount | S Source | T Returned Deposit | U Remarks | V SPACO ID.
//   One booking = one line per payment (merged vertically per column);
//   her per-booking Kpay fee / channel commission sits in Q/R on the same
//   lines. Receipts (A, Q, R, U, V) and fixed costs (Q/R) share the rows
//   below the bookings; 「Total Expenses:」 in Q closes the block.
//
// Rules:
//  • Rows carrying a SPACO booking id in the ID column are ours: rewritten
//    freely, cleared when the booking leaves the month.
//  • A hand-typed booking line (Time filled, no id) with the same date and
//    start time as a site booking is TAKEN OVER (id written, cells
//    refreshed). Any other hand-typed line is an obstacle: never touched,
//    reported as `unmatchedHand`.
//  • Receipt / expense lines (Vendor filled, no Time) are obstacles.
//  • Bookings are laid out top-down in date order; when the band is full,
//    rows are inserted where the layout got stuck so the SUM / COUNTA
//    ranges below keep covering them.
//
// PURE module — no firebase, no Graph. The sync layer applies `MirrorOp`s.

import {
  columnLetterToIndex, indexToColumnLetter, excelDateSerial, isReservedRow,
} from './receiptExtract';

// ── Layout ─────────────────────────────────────────────────────────────

export interface BookingSheetLayout {
  headerRow: number;
  /** Column letters. Optional ones are absent on older templates. */
  date: string; time: string; ppl: string;
  rent: string; bbq?: string; shisha?: string; cater?: string; drinks?: string;
  memberDiscount?: string; cardFee?: string; extPenalty?: string;
  total: string;
  txDate: string; txMethod: string; txAmount: string; txTotal: string;
  vendor: string; amount: string;
  source?: string; returnedDeposit?: string; remarks?: string;
  id: string;
}

const txt = (v: unknown) => String(v ?? '').trim().toLowerCase();

/** Find her booking header row and map every column by its label. */
export function detectBookingLayout(
  values: unknown[][], origin: { startCol: string; startRow: number } = { startCol: 'A', startRow: 1 },
  idColumn = 'V',
): BookingSheetLayout | null {
  const c0 = columnLetterToIndex(origin.startCol);
  const L = (i: number) => indexToColumnLetter(c0 + i);
  for (let r = 0; r < values.length; r++) {
    const row = (values[r] || []).map(txt);
    const timeI = row.indexOf('time');
    const pplI = row.findIndex((v) => /^(ppl|pax|人數)$/.test(v));
    if (timeI < 0 || pplI < 0 || pplI < timeI) continue;
    const find = (from: number, re: RegExp, to = row.length) => {
      for (let i = from; i < to; i++) if (re.test(row[i])) return i;
      return -1;
    };
    const dateI = find(0, /^(date|日期)$/, timeI);
    const totalI = find(pplI + 1, /^total\b/);
    if (dateI < 0 || totalI < 0) continue;
    const txDateI = find(totalI + 1, /^(date|日期)$/);
    const txMethodI = find(totalI + 1, /payment|付款|方式/);
    const txAmountI = find(Math.max(txMethodI, totalI) + 1, /^(amount|金額)/);
    const txTotalI = find(txAmountI + 1, /^total\b/);
    const vendorI = find(txTotalI + 1, /^(vendor|商戶|供應商)/);
    const amountI = find(vendorI + 1, /^(amount|金額|hk\$)/);
    if ([txDateI, txMethodI, txAmountI, txTotalI, vendorI, amountI].some((i) => i < 0)) continue;
    const cat = (re: RegExp) => { const i = find(pplI + 1, re, totalI); return i >= 0 ? L(i) : undefined; };
    const rent = cat(/^rent|租/);
    if (!rent) continue;
    const out: BookingSheetLayout = {
      headerRow: origin.startRow + r,
      date: L(dateI), time: L(timeI), ppl: L(pplI), rent,
      bbq: cat(/bbq|hotpot|燒烤|火鍋/), shisha: cat(/shisha|水煙/), cater: cat(/到會|cater/), drinks: cat(/drink|飲品/),
      memberDiscount: cat(/積分|優惠|discount|points/), cardFee: cat(/信用卡|手續費|surcharge|card/),
      extPenalty: cat(/加時|罰款|extension|penalty|overtime/),
      total: L(totalI), txDate: L(txDateI), txMethod: L(txMethodI), txAmount: L(txAmountI), txTotal: L(txTotalI),
      vendor: L(vendorI), amount: L(amountI), id: idColumn.toUpperCase(),
    };
    // Source / Returned Deposit / Remarks live in the banner rows above.
    for (let rr = 0; rr <= r; rr++) {
      const hr = (values[rr] || []).map(txt);
      for (let i = 0; i < hr.length; i++) {
        if (!out.source && /^source/.test(hr[i])) out.source = L(i);
        else if (!out.returnedDeposit && /returned|退按金|按金/.test(hr[i])) out.returnedDeposit = L(i);
        else if (!out.remarks && /^(remarks?|備註|備注)$/.test(hr[i])) out.remarks = L(i);
      }
    }
    return out;
  }
  return null;
}

// ── What a booking looks like on the sheet ─────────────────────────────

export interface MirrorTx { date: string; method: string; amount: number }
export interface MirrorDr { vendor: string; amount: number | null }

export interface MirrorBooking {
  id: string;
  /** YYYY-MM-DD and HH:MM — the match key against hand-typed lines. */
  date: string; startTime: string;
  /** Text for the Time cell, e.g. 「19:00-00:00」. */
  time: string;
  ppl: number;
  cats: { rent: number; bbq: number; shisha: number; cater: number; drinks: number; extPenalty: number };
  /** Promo / points discount as a NEGATIVE number (0 = none). */
  memberDiscount: number;
  /** Card surcharge the customer paid (income). */
  cardFee: number;
  txs: MirrorTx[];
  /** Per-booking DR lines (Kpay fee, channel commission, 折扣優惠). */
  dr: MirrorDr[];
  source: string;
  returnedDeposit: number | null;
  remarks: string;
}

export const spanOf = (b: MirrorBooking) => Math.max(1, b.txs.length, b.dr.length);

// ── Reading the band ───────────────────────────────────────────────────

export type BandKind = 'blank' | 'owned' | 'hand' | 'cont' | 'expense' | 'other';
export interface BandRow {
  row: number; kind: BandKind;
  /** owned: the booking id; hand: date serial + time text for matching. */
  id?: string; span?: number; dateSerial?: number | null; time?: string;
}
export interface BandAnalysis { rows: BandRow[]; totalRow: number | null }

const isBlank = (v: unknown) => v === null || v === undefined || v === '' || v === 0;

function spanFromFormula(f: unknown, col: string, row: number): number {
  if (typeof f !== 'string') return 1;
  const re = new RegExp(`^=\\s*SUM\\(\\$?${col}\\$?(\\d+):\\$?${col}\\$?(\\d+)\\)$`, 'i');
  const m = re.exec(f.trim());
  if (!m) return 1;
  const a = +m[1]; const b = +m[2];
  if (a !== row || b < a || b - a > 8) return 1;
  return b - a + 1;
}

/** Classify every line between the header and 「Total Expenses:」. */
export function analyzeBand(
  values: unknown[][], formulas: unknown[][], origin: { startCol: string; startRow: number }, layout: BookingSheetLayout,
): BandAnalysis {
  const c0 = columnLetterToIndex(origin.startCol);
  const ci = (letter: string) => columnLetterToIndex(letter) - c0;
  const cell = (r: number, letter: string) => { const i = ci(letter); return i < 0 ? null : (values[r] || [])[i]; };
  const fcell = (r: number, letter: string) => { const i = ci(letter); return i < 0 ? null : (formulas[r] || [])[i]; };
  const rows: BandRow[] = [];
  let totalRow: number | null = null;
  const first = layout.headerRow - origin.startRow + 1;
  let skip = 0;
  for (let r = Math.max(0, first); r < values.length; r++) {
    const rowNo = origin.startRow + r;
    const vendor = String(cell(r, layout.vendor) ?? '').trim();
    if (/^total\s*expenses?/i.test(vendor)) { totalRow = rowNo; break; }
    // Her Sales total line (=SUM(D6:D40) under Rent) also closes the band
    // on a sheet without the Total Expenses label.
    const rentF = fcell(r, layout.rent);
    if (typeof rentF === 'string' && /^=\s*SUM\([A-Z]+\d+:[A-Z]+\d+\)$/i.test(rentF) && spanFromFormula(rentF, layout.rent, rowNo) === 1 && /\d+:/.test(rentF)) {
      const m = /(\d+):[A-Z]+(\d+)/i.exec(rentF);
      if (m && +m[2] - +m[1] > 8) { totalRow = rowNo; break; }
    }
    if (skip > 0) { skip--; rows.push({ row: rowNo, kind: 'cont' }); continue; }
    const time = String(cell(r, layout.time) ?? '').trim();
    const id = String(cell(r, layout.id) ?? '').trim();
    const hasTx = !isBlank(cell(r, layout.txAmount)) || !isBlank(cell(r, layout.txDate));
    if (time) {
      const span = spanFromFormula(fcell(r, layout.txTotal), layout.txAmount, rowNo);
      skip = span - 1;
      const d = cell(r, layout.date);
      const dateSerial = typeof d === 'number' ? Math.floor(d) : (typeof d === 'string' ? excelDateSerial(d.slice(0, 10)) : null);
      rows.push(id
        ? { row: rowNo, kind: 'owned', id, span, dateSerial, time }
        : { row: rowNo, kind: 'hand', span, dateSerial, time });
      continue;
    }
    if (hasTx && rows.length > 0) {
      // A second payment line under a booking whose P was typed as a number
      // rather than =SUM(): still part of that booking.
      const prev = rows[rows.length - 1];
      let head = prev;
      for (let k = rows.length - 1; k >= 0 && rows[k].kind === 'cont'; k--) head = rows[k - 1] || head;
      if (head && (head.kind === 'owned' || head.kind === 'hand')) {
        head.span = (head.span || 1) + 1;
        rows.push({ row: rowNo, kind: 'cont' });
        continue;
      }
    }
    const rowVals = values[r] || [];
    if (rowVals.every(isBlank) && !isReservedRow(formulas, r, rowNo)) { rows.push({ row: rowNo, kind: 'blank' }); continue; }
    rows.push({ row: rowNo, kind: vendor || !isBlank(cell(r, layout.amount)) || id ? 'expense' : 'other' });
  }
  return { rows, totalRow };
}

// ── Planning ───────────────────────────────────────────────────────────

export type MirrorOp =
  | { op: 'insertRows'; at: number; count: number }
  | { op: 'unmerge'; range: string }
  | { op: 'clear'; range: string }
  | { op: 'write'; address: string; formulas: Array<Array<string | number>> }
  | { op: 'merge'; range: string };

export interface MirrorPlan {
  ops: MirrorOp[];
  placed: Array<{ id: string; row: number; span: number; changed: boolean }>;
  /** Hand-typed booking lines the site has no booking for (left alone). */
  unmatchedHand: Array<{ row: number; date: string | null; time: string }>;
  insertedRows: number;
  totalRow: number | null;
  error?: string;
}

const PAYMENT_LABELS: Record<string, string> = {
  kpay: 'Kpay', fps: 'FPS', bank: 'FPS', cash: 'Cash', stripe: 'Stripe', other: 'Other',
};
/** Her spelling of a payment rail (『Kpay』, 『FPS』); refunds keep 退款(). */
export function paymentLabel(method: string): string {
  const m = /^退款\((.+)\)$/.exec(method);
  if (m) return `退款(${PAYMENT_LABELS[m[1]] || m[1]})`;
  return PAYMENT_LABELS[method] || method;
}

function serialToYmd(serial: number): string {
  const ms = Date.UTC(1899, 11, 30) + serial * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

const normNum = (v: unknown): number | null => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  return null;
};

/** Cell equality as Graph reports it back (formulas as text, dates as serials). */
export function sameCell(have: unknown, want: string | number): boolean {
  if (isBlank(have) && (want === '' || want === 0)) return true;
  if (typeof want === 'number') { const n = normNum(have); return n !== null && Math.abs(n - want) < 0.005; }
  if (typeof want === 'string' && want.startsWith('=')) return typeof have === 'string' && have.replace(/\s+/g, '').toUpperCase() === want.replace(/\s+/g, '').toUpperCase();
  const n = normNum(want); if (n !== null) { const h = normNum(have); return h !== null && Math.abs(h - n) < 0.005; }
  return String(have ?? '').trim() === String(want).trim();
}

/** Build the cell block (A..lastCol × span) for one booking at `row`.
 *  `keepRemarks` = current text of her Remarks cell on that line, kept
 *  when the site has nothing to say. */
export function bookingBlock(
  b: MirrorBooking, row: number, layout: BookingSheetLayout, lastCol: string, keepRemarks: string[] = [],
): Array<Array<string | number>> {
  const span = spanOf(b);
  const c0 = columnLetterToIndex('A');
  const width = columnLetterToIndex(lastCol) - c0 + 1;
  const idx = (letter?: string) => (letter ? columnLetterToIndex(letter) - c0 : -1);
  const salesFrom = layout.rent;
  const salesTo = indexToColumnLetter(columnLetterToIndex(layout.total) - 1);
  const out: Array<Array<string | number>> = [];
  for (let i = 0; i < span; i++) {
    const r = row + i;
    const line: Array<string | number> = new Array(width).fill('');
    const set = (letter: string | undefined, v: string | number | null | undefined) => {
      const k = idx(letter); if (k < 0 || k >= width) return;
      line[k] = v === null || v === undefined ? '' : v;
    };
    const money = (n: number) => (n ? Math.round(n * 100) / 100 : '');
    if (i === 0) {
      set(layout.date, excelDateSerial(b.date) ?? b.date);
      set(layout.time, b.time);
      set(layout.ppl, b.ppl);
      set(layout.rent, money(b.cats.rent));
      set(layout.bbq, money(b.cats.bbq));
      set(layout.shisha, money(b.cats.shisha));
      set(layout.cater, money(b.cats.cater));
      set(layout.drinks, money(b.cats.drinks));
      set(layout.memberDiscount, money(b.memberDiscount));
      set(layout.cardFee, money(b.cardFee));
      set(layout.extPenalty, money(b.cats.extPenalty));
      set(layout.source, b.source);
      set(layout.returnedDeposit, b.returnedDeposit === null ? '' : money(b.returnedDeposit) || (b.returnedDeposit === 0 ? 0 : ''));
      set(layout.id, b.id);
      const txSum = b.txs.reduce((s, t) => s + t.amount, 0);
      set(layout.txTotal, span > 1 ? `=SUM(${layout.txAmount}${row}:${layout.txAmount}${row + span - 1})` : (b.txs.length ? money(txSum) || 0 : ''));
    }
    // Total only on the first line: L is merged down the block, and Excel
    // keeps just the top cell of a merge. A formula written on the lower
    // lines vanished on merge, so every later diff saw "formula expected,
    // cell blank" and rewrote the block each run (2026-12-04 loop).
    if (i === 0) set(layout.total, `=SUM(${salesFrom}${r}:${salesTo}${r})`);
    const t = b.txs[i];
    if (t) {
      set(layout.txDate, t.date ? (excelDateSerial(t.date) ?? t.date) : '');
      set(layout.txMethod, paymentLabel(t.method));
      set(layout.txAmount, Math.round(t.amount * 100) / 100);
    }
    const d = b.dr[i];
    if (d) { set(layout.vendor, d.vendor); set(layout.amount, d.amount === null ? '' : money(d.amount) || 0); }
    if (layout.remarks) set(layout.remarks, i === 0 && b.remarks ? b.remarks.slice(0, 200) : (keepRemarks[i] ?? ''));
    out.push(line);
  }
  return out;
}

/** Columns merged vertically when a booking spans several lines — hers:
 *  every booking-level column, P, Q/R (when one DR line), S, T, U. */
function mergeColumns(b: MirrorBooking, layout: BookingSheetLayout): string[] {
  const cols = [
    layout.date, layout.time, layout.ppl, layout.rent, layout.bbq, layout.shisha, layout.cater, layout.drinks,
    layout.memberDiscount, layout.cardFee, layout.extPenalty, layout.total, layout.txTotal,
    ...(b.dr.length <= 1 ? [layout.vendor, layout.amount] : []),
    layout.source, layout.returnedDeposit, layout.remarks,
  ];
  return cols.filter((c): c is string => !!c);
}

export interface PlanInput {
  values: unknown[][]; formulas: unknown[][];
  origin: { startCol: string; startRow: number };
  layout: BookingSheetLayout;
  bookings: MirrorBooking[];
  /** Rightmost column the mirror owns (default: the ID column). */
  lastCol?: string;
}

/** How far a hand-typed start time may sit from the site's and still be
 *  the same booking (18:15 vs 18:00; a party moved by an hour). */
export const TAKEOVER_WINDOW_MIN = 120;

function minutesOfDay(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  return m ? +m[1] * 60 + +m[2] : null;
}

export function planBookingMirror(input: PlanInput): MirrorPlan {
  const { values, formulas, origin, layout } = input;
  const lastCol = input.lastCol || layout.id;
  const band = analyzeBand(values, formulas, origin, layout);
  if (!band.totalRow) return { ops: [], placed: [], unmatchedHand: [], insertedRows: 0, totalRow: null, error: 'sheet 搵唔到「Total Expenses:」行，唔知 booking 區到邊度為止' };
  const c0 = columnLetterToIndex(origin.startCol);
  const ci = (letter: string) => columnLetterToIndex(letter) - c0;
  const valueAt = (row: number, letter: string): unknown => { const i = ci(letter); const r = row - origin.startRow; return i < 0 || r < 0 ? null : (values[r] || [])[i]; };
  const formulaAt = (row: number, letter: string): unknown => { const i = ci(letter); const r = row - origin.startRow; return i < 0 || r < 0 ? null : (formulas[r] || [])[i]; };

  const bookings = [...input.bookings].sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime) || a.id.localeCompare(b.id));
  const byId = new Map(bookings.map((b) => [b.id, b]));

  // ── Where things are now (original line numbers) ──
  // `current`: the line each booking already has (its own id, or a
  // hand-typed line with the same date + start time). `obstacles`: lines
  // never touched — expenses, odd lines, hand-typed bookings we cannot match.
  const current = new Map<string, { row: number; span: number }>();
  const obstacles = new Set<number>();
  const unmatchedHand: MirrorPlan['unmatchedHand'] = [];
  const unmatched = new Set(bookings.map((b) => b.id));
  for (const r of band.rows) {
    if (r.kind === 'owned' && r.id && byId.has(r.id) && !current.has(r.id)) { current.set(r.id, { row: r.row, span: r.span || 1 }); unmatched.delete(r.id); }
  }
  // Pass 1: exact date + start time. Pass 2: same date, start within
  // TAKEOVER_WINDOW_MIN and no other candidate either way — the booking's
  // time was changed on the site (or she typed 18:15 for an 18:00 start),
  // and a second line for the same party is the one thing she never wants
  // (Heidi 2026-12-05, 灣仔 11-15 shown twice).
  const handRows = band.rows.filter((r) => r.kind === 'hand');
  const handTaken = new Set<number>();
  for (const r of handRows) {
    const start = (r.time || '').slice(0, 5);
    const hit = bookings.find((b) => unmatched.has(b.id) && r.dateSerial !== null && r.dateSerial !== undefined
      && excelDateSerial(b.date) === r.dateSerial && (start === b.startTime || (r.time || '').startsWith(b.startTime)));
    if (hit) { current.set(hit.id, { row: r.row, span: r.span || 1 }); unmatched.delete(hit.id); handTaken.add(r.row); }
  }
  for (const r of handRows) {
    if (handTaken.has(r.row) || r.dateSerial === null || r.dateSerial === undefined) continue;
    const start = minutesOfDay((r.time || '').slice(0, 5));
    const sameDay = bookings.filter((b) => unmatched.has(b.id) && excelDateSerial(b.date) === r.dateSerial);
    const near = start === null ? [] : sameDay.filter((b) => {
      const m = minutesOfDay(b.startTime); return m !== null && Math.abs(m - start) <= TAKEOVER_WINDOW_MIN;
    });
    if (near.length === 1) {
      const b = near[0];
      const rivals = handRows.filter((h) => h !== r && !handTaken.has(h.row) && h.dateSerial === r.dateSerial
        && (() => { const m = minutesOfDay((h.time || '').slice(0, 5)); const bm = minutesOfDay(b.startTime); return m !== null && bm !== null && Math.abs(m - bm) <= TAKEOVER_WINDOW_MIN; })());
      if (rivals.length === 0) { current.set(b.id, { row: r.row, span: r.span || 1 }); unmatched.delete(b.id); handTaken.add(r.row); }
    }
  }
  for (const r of band.rows) {
    if (r.kind === 'hand') {
      if (handTaken.has(r.row)) continue;
      unmatchedHand.push({ row: r.row, date: r.dateSerial != null ? serialToYmd(r.dateSerial) : null, time: r.time || '' });
      for (let k = 0; k < (r.span || 1); k++) obstacles.add(r.row + k);
    } else if (r.kind === 'expense' || r.kind === 'other') obstacles.add(r.row);
  }
  const bandStart = layout.headerRow + 1;
  const bandEnd = band.totalRow - 1;
  const taken = new Set<number>();
  const blocked = (row: number) => row < bandStart || row > bandEnd || obstacles.has(row) || taken.has(row);

  // Inserts: original line → how many new lines appear just BEFORE it.
  const inserts = new Map<number, number>();
  const addInsert = (at: number, n: number) => { if (n > 0) inserts.set(at, (inserts.get(at) || 0) + n); };
  const sumInserts = (pred: (at: number) => boolean) => { let s = 0; inserts.forEach((n, at) => { if (pred(at)) s += n; }); return s; };
  const mapRow = (r: number) => r + sumInserts((at) => at <= r);      // an existing line's final number
  const mapBefore = (r: number) => r + sumInserts((at) => at < r);    // first line of an insert placed before r

  type Placement = { kind: 'row'; s: number; span: number } | { kind: 'ins'; o: number; j: number; span: number };
  const target = new Map<string, Placement>();

  // ── Phase 1: bookings that already have a line keep it (her sheet stays
  //    put). A booking that gained a payment grows into the free lines
  //    below it, else new lines are inserted right there.
  const anchored = Array.from(current.entries()).filter(([id]) => byId.has(id)).sort((a, b) => a[1].row - b[1].row);
  for (const [, cur] of anchored) for (let k = 0; k < cur.span; k++) taken.add(cur.row + k);
  for (const [id, cur] of anchored) {
    const n = spanOf(byId.get(id)!);
    if (n <= cur.span) {
      for (let k = n; k < cur.span; k++) taken.delete(cur.row + k); // shrank: lines below become free
    } else {
      let extra = n - cur.span; let r = cur.row + cur.span;
      while (extra > 0 && r <= bandEnd && !blocked(r)) { taken.add(r); r++; extra--; }
      addInsert(r, extra);
    }
    target.set(id, { kind: 'row', s: cur.row, span: n });
  }

  // ── Phase 2: new bookings, in date order, first fit from the top. A run
  //    of free lines too short for the booking is still used, with the
  //    missing lines inserted after it; no free line at all → insert
  //    before the line the pointer is stuck on.
  let p = bandStart;
  for (const b of bookings) {
    if (target.has(b.id)) continue;
    const n = spanOf(b);
    let s = p; let partial: { s: number; k: number } | null = null; let full = -1;
    while (s <= bandEnd) {
      if (blocked(s)) { s++; continue; }
      let k = 0; while (s + k <= bandEnd && !blocked(s + k)) k++;
      if (k >= n) { full = s; break; }
      if (!partial) partial = { s, k };
      s += k;
    }
    if (full >= 0) {
      for (let k = 0; k < n; k++) taken.add(full + k);
      target.set(b.id, { kind: 'row', s: full, span: n }); p = full + n;
    } else if (partial) {
      for (let k = 0; k < partial.k; k++) taken.add(partial.s + k);
      addInsert(partial.s + partial.k, n - partial.k);
      target.set(b.id, { kind: 'row', s: partial.s, span: n }); p = partial.s + partial.k;
    } else {
      const o = p; const j = inserts.get(o) || 0;
      addInsert(o, n);
      target.set(b.id, { kind: 'ins', o, j, span: n });
    }
  }
  const finalRow = (pl: Placement) => (pl.kind === 'row' ? mapRow(pl.s) : mapBefore(pl.o) + pl.j);

  const ops: MirrorOp[] = [];
  // Inserts bottom-up, each at its ORIGINAL line, so none shifts another.
  let inserted = 0;
  for (const [at, n] of Array.from(inserts.entries()).sort((a, b) => b[0] - a[0])) { ops.push({ op: 'insertRows', at, count: n }); inserted += n; }

  const salesTo = indexToColumnLetter(columnLetterToIndex(layout.total) - 1);
  const restoreTotal = (r: number) => ops.push({ op: 'write', address: `${layout.total}${r}`, formulas: [[`=SUM(${layout.rent}${r}:${salesTo}${r})`]] });

  // ── Vacate: our lines whose booking left the month (or a duplicate line),
  //    and the tail of a booking that now needs fewer lines.
  for (const r of band.rows) {
    if (r.kind !== 'owned') continue;
    const cur = r.id ? current.get(r.id) : undefined;
    if (cur && cur.row === r.row && byId.has(r.id!)) continue; // anchored — handled below
    const r1 = mapRow(r.row); const r2 = r1 + (r.span || 1) - 1;
    ops.push({ op: 'unmerge', range: `A${r1}:${lastCol}${r2}` }, { op: 'clear', range: `A${r1}:${lastCol}${r2}` });
    for (let x = r1; x <= r2; x++) restoreTotal(x);
  }
  for (const [id, cur] of anchored) {
    const n = spanOf(byId.get(id)!);
    if (n >= cur.span) continue;
    const r0 = mapRow(cur.row);
    ops.push({ op: 'unmerge', range: `A${r0}:${lastCol}${r0 + cur.span - 1}` });
    const r1 = r0 + n; const r2 = r0 + cur.span - 1;
    ops.push({ op: 'clear', range: `A${r1}:${lastCol}${r2}` });
    for (let x = r1; x <= r2; x++) restoreTotal(x);
  }

  // ── Write every booking whose cells differ from what the sheet shows.
  const placed: MirrorPlan['placed'] = [];
  for (const b of bookings) {
    const pl = target.get(b.id)!;
    const cur = current.get(b.id);
    const r1 = finalRow(pl); const n = pl.span; const r2 = r1 + n - 1;
    const anchoredHere = !!cur && pl.kind === 'row' && pl.s === cur.row;
    const keep: string[] = [];
    if (anchoredHere && layout.remarks) for (let i = 0; i < Math.min(n, cur!.span); i++) keep.push(String(valueAt(cur!.row + i, layout.remarks) ?? ''));
    const block = bookingBlock(b, r1, layout, lastCol, keep);
    let changed = !(anchoredHere && cur!.span === n);
    if (!changed) {
      // Compare against the block as it reads on the sheet TODAY (its
      // formulas name the original lines; Excel renumbers them on insert).
      const today = r1 === cur!.row ? block : bookingBlock(b, cur!.row, layout, lastCol, keep);
      outer: for (let i = 0; i < today.length; i++) {
        for (let k = 0; k < today[i].length; k++) {
          const letter = indexToColumnLetter(k);
          const f = formulaAt(cur!.row + i, letter);
          const have = typeof f === 'string' && f.startsWith('=') ? f : valueAt(cur!.row + i, letter);
          if (!sameCell(have, today[i][k])) { changed = true; break outer; }
        }
      }
    }
    placed.push({ id: b.id, row: r1, span: n, changed });
    if (!changed) continue;
    const oldEnd = anchoredHere ? r1 + Math.max(n, cur!.span) - 1 : r2;
    ops.push({ op: 'unmerge', range: `A${r1}:${lastCol}${oldEnd}` });
    ops.push({ op: 'write', address: `A${r1}:${lastCol}${r2}`, formulas: block });
    if (n > 1) for (const col of mergeColumns(b, layout)) ops.push({ op: 'merge', range: `${col}${r1}:${col}${r2}` });
  }

  return { ops, placed, unmatchedHand, insertedRows: inserted, totalRow: band.totalRow };
}

// ── BookingRecord → MirrorBooking ──────────────────────────────────────
// Kept here (pure) so the sync layer only loads data and applies ops.

export interface MirrorContext {
  /** Channel id → display label (her Source column). */
  channelLabel: (channelId: string | null | undefined, fallback?: string | null) => string;
  /** Channel id → commission rule. */
  commissionRule: (channelId: string | null | undefined) => { pct: number; base: 'rent' | 'total' } | undefined;
  /** KPay fee for this booking: amount and whether every line is from a statement. */
  kpayFee: (bookingId: string) => { fee: number; allActual: boolean };
}

export interface MirrorSourceBooking {
  id: string; date: string; endDate?: string; startTime: string; endTime: string;
  guestCount: number; adultCount?: number; childCount?: number;
  marketingChannel?: string | null; marketingChannelLabel?: string | null; marketingChannelOther?: string;
  promoDiscount?: number; pointsDiscount?: number;
  depositRefund?: unknown;
  adminDiscount?: { note?: string } | null;
  payments?: Array<{ note?: string | null }>;
}

export function toMirrorBooking(
  b: MirrorSourceBooking,
  derived: {
    cats: MirrorBooking['cats'];
    txs: Array<{ date: string; method: string; amount: number; surcharge: number; note?: string }>;
    commission: number; adminDiscount: number;
    /** 會員積分優惠 as 月結 computes it (negative; free-drinks promo folded
     *  into Drinks). When given, the Excel line equals the 月結 row. */
    pointsPromo?: number;
  },
  ctx: MirrorContext,
): MirrorBooking {
  const pplEquiv = (b.adultCount ?? b.guestCount) + 0.5 * (b.childCount ?? 0);
  const dr: MirrorDr[] = [];
  if (derived.commission > 0) dr.push({ vendor: ctx.channelLabel(b.marketingChannel, b.marketingChannelLabel) || 'Commission', amount: derived.commission });
  const kf = ctx.kpayFee(b.id);
  if (kf.fee > 0) dr.push({ vendor: kf.allActual ? 'Kpay' : 'Kpay (est.)', amount: kf.fee });
  if (derived.adminDiscount > 0) dr.push({ vendor: `折扣優惠${b.adminDiscount?.note ? `（${b.adminDiscount.note}）` : ''}`, amount: derived.adminDiscount });
  const refund = b.depositRefund as { amount?: number } | undefined;
  const notes: string[] = [];
  if ((b.childCount ?? 0) > 0) notes.push(`${b.adultCount ?? b.guestCount}A+${b.childCount}C`);
  if (b.endDate && b.endDate !== b.date) notes.push(`過夜→${b.endDate}`);
  for (const p of b.payments || []) if (p.note) notes.push(`「${p.note}」`);
  if ((b.promoDiscount || 0) > 0) notes.push(`優惠碼 -${b.promoDiscount}`);
  if ((b.pointsDiscount || 0) > 0) notes.push(`積分 -${b.pointsDiscount}`);
  const source = b.marketingChannel === 'loyalty_member'
    ? 'Loyalty Member'
    : (ctx.channelLabel(b.marketingChannel, b.marketingChannelLabel) + (b.marketingChannelOther ? `: ${b.marketingChannelOther}` : ''));
  return {
    id: b.id, date: b.date, startTime: b.startTime, time: `${b.startTime}-${b.endTime}`,
    ppl: Math.round(pplEquiv * 10) / 10,
    cats: derived.cats,
    memberDiscount: derived.pointsPromo ?? -((b.promoDiscount || 0) + (b.pointsDiscount || 0)),
    cardFee: Math.round(derived.txs.reduce((s, t) => s + (t.surcharge || 0), 0) * 100) / 100,
    // Amount column = money that actually arrived, surcharge included —
    // the figure she reconciles against the bank / KPay statement. The
    // surcharge itself is also shown once in 信用卡手續費, so her Total
    // (D..K) + deposit still equals the payments.
    txs: derived.txs.map((t) => ({ date: t.date, method: t.method, amount: Math.round((t.amount + (t.surcharge || 0)) * 100) / 100 })),
    dr,
    source,
    returnedDeposit: typeof refund?.amount === 'number' ? refund.amount : null,
    remarks: notes.join(' '),
  };
}
