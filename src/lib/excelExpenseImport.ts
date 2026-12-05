/**
 * Excel 支出 → 網站 (Heidi 2026-12-06: 「雙向同步」).
 *
 * The receipt sync writes site expenses INTO her Financial Master month
 * sheets. This is the other direction: lines she typed by hand in the
 * Expenses block (Vendor / Amount, date in A, remarks in U, no SPACO ID
 * in V) become `expenses` rows with source 'excel', and the SPACO ID is
 * written back into V so the line is recognised from then on. After
 * that, an amount / vendor / date / remark she changes in Excel updates
 * the site row, and a line she removes deletes the site row (only rows
 * that came FROM Excel are deleted — a receipt or site row that lost its
 * line is reported, not deleted).
 *
 * Pure planner: given one sheet's used range and the site's rows for that
 * branch-month, say what to create, adopt, update, delete. The server
 * applies it (excelExpenseImportServer).
 */
import type { ExpenseRecord } from '@/types';
import { columnLetterToIndex, isReservedRow, monthSheetCells, normalizeDate, type MonthLayout } from './receiptExtract';

export interface ImportLayout extends MonthLayout { idColumn: string }

export interface ExcelHandLine { row: number; vendor: string; amount: number; date: string; note: string }

export interface ExcelImportPlan {
  sheet: string;
  /** Hand-typed lines with no SPACO ID and no matching site row → new 'excel' expenses. */
  creates: ExcelHandLine[];
  /** Hand-typed lines that match an existing site row (same amount, same name) that was never
   *  written to Excel — the site row takes the line instead of a duplicate being created. */
  adopts: Array<ExcelHandLine & { id: string }>;
  /** Lines with a SPACO ID whose cells differ from the site row. */
  updates: Array<{ id: string; row: number; patch: Partial<Pick<ExpenseRecord, 'item' | 'amount' | 'date' | 'note'>> }>;
  /** Site rows that came from Excel and whose line is gone → delete on the site. */
  deletes: Array<{ id: string; item: string; amount: number }>;
  /** Site rows (receipt / manual / recurring) whose line is gone — reported only. */
  missing: Array<{ id: string; item: string; amount: number; source: string }>;
  /** Lines carrying an ID the site does not know (row deleted on the site, Excel kept it). */
  unknownIds: Array<{ row: number; id: string; vendor: string; amount: number }>;
}

const isBlank = (v: unknown) => v === null || v === undefined || v === '' || v === 0;
const LABELS = /^(vendor|amount|total|expenses?|remarks?|date|商戶|供應商|金額|備註|備注|日期)\s*:?$/i;

/** Excel serial (days since 1899-12-30) or a typed date → YYYY-MM-DD. */
export function cellDate(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return normalizeDate(v);
}

/** Loose name match for adopting a site row: same text ignoring spaces / case,
 *  or one is the start of the other (Taobao vs Taobao · balloons). */
export function sameVendor(a: string, b: string): boolean {
  const n = (s: string) => (s || '').replace(/\s+/g, '').toLowerCase();
  const x = n(a); const y = n(b.split(' · ')[0]);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

export function planExcelImport(
  args: {
    sheet: string;
    values: unknown[][]; formulas?: unknown[][];
    origin: { startCol: string; startRow: number };
    layout: ImportLayout;
    month: string;
    /** The site's rows for this branch-month (every source). */
    existing: ExpenseRecord[];
    /** Any site row by id (rows of other months can sit on this sheet). */
    byId?: Map<string, ExpenseRecord>;
  },
): ExcelImportPlan {
  const { values, formulas, origin, layout, sheet } = args;
  const c0 = columnLetterToIndex(origin.startCol);
  const col = (letter: string | undefined) => (letter ? columnLetterToIndex(letter) - c0 : -1);
  const vi = col(layout.vendorColumn); const ai = col(layout.amountColumn); const ii = col(layout.idColumn);
  const di = col(layout.dateColumn); const ni = col(layout.noteColumn);
  const cell = (r: number, ci: number) => (ci < 0 ? null : (values[r] || [])[ci]);
  const formula = (r: number, ci: number) => (ci < 0 ? null : (formulas?.[r] || [])[ci]);
  const isFormula = (r: number, ci: number) => typeof formula(r, ci) === 'string' && String(formula(r, ci)).startsWith('=');
  const rowNo = (r: number) => origin.startRow + r;
  const byId = args.byId || new Map(args.existing.map((e) => [e.id, e]));
  const plan: ExcelImportPlan = { sheet, creates: [], adopts: [], updates: [], deletes: [], missing: [], unknownIds: [] };
  const seenIds = new Set<string>();
  const adoptable = args.existing.filter((e) => e.source !== 'excel' && !(e.excel?.synced && e.excel?.sheet));
  const adopted = new Set<string>();

  const firstData = layout.headerRow - origin.startRow + 1;
  for (let r = Math.max(0, firstData); r < values.length; r++) {
    const vendor = String(cell(r, vi) ?? '').trim();
    if (/^total\s*expenses?/i.test(vendor)) break;
    const id = String(cell(r, ii) ?? '').trim();
    const amountRaw = cell(r, ai);
    const amount = typeof amountRaw === 'number' ? Math.round(amountRaw * 100) / 100 : Number(String(amountRaw ?? '').replace(/[^0-9.-]/g, ''));
    const date = cellDate(cell(r, di));
    const note = String(cell(r, ni) ?? '').trim().slice(0, 300);

    if (id) {
      seenIds.add(id);
      const doc = byId.get(id);
      if (!doc) { plan.unknownIds.push({ row: rowNo(r), id, vendor, amount: Number.isFinite(amount) ? amount : 0 }); continue; }
      const want = monthSheetCells(doc);
      const patch: ExcelImportPlan['updates'][number]['patch'] = {};
      if (Number.isFinite(amount) && !isFormula(r, ai) && Math.abs(amount - doc.amount) > 0.005) patch.amount = amount;
      if (vendor && vendor !== want.vendor) {
        const rest = (doc.item || '').split(' · ').slice(1).join(' · ');
        patch.item = (rest ? `${vendor} · ${rest}` : vendor).slice(0, 100);
      }
      if (date && date !== doc.date) patch.date = date;
      if (note && note !== want.note) patch.note = note;
      if (Object.keys(patch).length) plan.updates.push({ id, row: rowNo(r), patch });
      continue;
    }

    // No ID: a hand-typed expense line is one with a vendor, a typed (not
    // computed) amount, and nothing in the booking columns between the
    // date and the vendor — her Q/R on a booking row hold that booking's
    // Kpay fee / commission, which the site derives itself.
    if (!vendor || LABELS.test(vendor) || isFormula(r, vi)) continue;
    if (!Number.isFinite(amount) || isFormula(r, ai) || isBlank(amountRaw)) continue;
    if (isReservedRow(formulas, r, rowNo(r))) continue;
    const row = values[r] || [];
    let bookingish = false;
    for (let k = Math.max(0, di + 1); k < vi; k++) if (!isBlank(row[k]) && !isFormula(r, k)) { bookingish = true; break; }
    if (bookingish) continue;

    const line: ExcelHandLine = { row: rowNo(r), vendor: vendor.slice(0, 100), amount, date: date || `${args.month}-01`, note };
    const twin = adoptable.find((e) => !adopted.has(e.id) && Math.abs(e.amount - amount) < 0.005 && sameVendor(vendor, e.item));
    if (twin) { adopted.add(twin.id); plan.adopts.push({ ...line, id: twin.id }); }
    else plan.creates.push(line);
  }

  for (const e of args.existing) {
    if (seenIds.has(e.id) || adopted.has(e.id)) continue;
    if (e.source === 'excel') {
      if (e.excel?.sheet === sheet) plan.deletes.push({ id: e.id, item: e.item, amount: e.amount });
    } else if (e.excel?.synced && e.excel?.sheet === sheet) {
      plan.missing.push({ id: e.id, item: e.item, amount: e.amount, source: e.source });
    }
  }
  return plan;
}
