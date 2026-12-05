import { describe, expect, it } from 'vitest';
import { cellDate, planExcelImport, sameVendor } from './excelExpenseImport';
import type { ExpenseRecord } from '@/types';

// Her month sheet, A..V. Header row 5: Date … Vendor(Q) Amount(R) … Remarks(U) SPACO ID(V).
const COLS = 22;
const blank = (): unknown[] => Array.from({ length: COLS }, () => '');
function line(parts: Partial<Record<'A' | 'B' | 'O' | 'Q' | 'R' | 'U' | 'V', unknown>>): unknown[] {
  const r = blank();
  const at = (l: string) => l.charCodeAt(0) - 65;
  for (const [k, v] of Object.entries(parts)) r[at(k)] = v;
  return r;
}
const header = (() => { const r = blank(); r[0] = 'Date'; r[1] = 'Time'; r[16] = 'Vendor'; r[17] = 'Amount'; r[20] = 'Remarks'; r[21] = 'SPACO ID'; return r; })();
const layout = { headerRow: 5, vendorColumn: 'Q', amountColumn: 'R', dateColumn: 'A', noteColumn: 'U', idColumn: 'V' };
const origin = { startCol: 'A', startRow: 5 };
const doc = (p: Partial<ExpenseRecord> & { id: string }): ExpenseRecord => ({
  branchKey: 'wc', month: '2026-11', date: '2026-11-10', item: 'x', amount: 1, source: 'manual', createdBy: 'u', createdAt: null, ...p,
});

describe('planExcelImport', () => {
  it('creates hand-typed lines, skips booking rows, labels and formulas, and stops at Total', () => {
    const values = [
      header,
      line({ A: 46330, Q: 'Rent', R: 12800, U: 'Nov rent' }),              // hand line
      line({ A: 46330, B: '18:00-22:00', O: 5000, Q: 'Kpay (est.)', R: 75 }), // booking row: Q/R hold its fee
      line({ Q: 'Taobao', R: 350 }),                                         // hand line, no date
      line({ Q: 'Total Expenses:', R: 13225 }),
      line({ Q: 'After total', R: 999 }),
    ];
    const formulas = values.map(() => blank());
    formulas[4][17] = '=SUM(R6:R8)';
    const plan = planExcelImport({ sheet: 'NOV-2026', values, formulas, origin, layout, month: '2026-11', existing: [] });
    expect(plan.creates).toEqual([
      { row: 6, vendor: 'Rent', amount: 12800, date: '2026-11-04', note: 'Nov rent' },
      { row: 8, vendor: 'Taobao', amount: 350, date: '2026-11-01', note: '' },
    ]);
    expect(plan.adopts).toEqual([]);
  });

  it('adopts a site row the line duplicates instead of creating a second one', () => {
    const values = [header, line({ Q: 'Rent', R: 12800 }), line({ Q: 'Management fee', R: 3000 })];
    const existing = [doc({ id: 'rent1', item: 'Rent 租金', amount: 12800, source: 'recurring' }), doc({ id: 'mf', item: '管理費', amount: 3000, source: 'recurring' })];
    const plan = planExcelImport({ sheet: 'NOV-2026', values, origin, layout, month: '2026-11', existing });
    expect(plan.adopts.map((a) => [a.id, a.row])).toEqual([['rent1', 6]]);
    expect(plan.creates.map((c) => c.vendor)).toEqual(['Management fee']);
    expect(plan.deletes).toEqual([]);
  });

  it('updates a line with an ID whose cells changed, and ignores a formula amount', () => {
    const values = [
      header,
      line({ A: 46334, Q: 'HK Electric', R: 400, U: 'corrected', V: 'r1' }),
      line({ Q: 'Coco', R: 88, V: 'e1' }),
      line({ Q: 'Derived', R: 0, V: 'r2' }),
    ];
    const formulas = values.map(() => blank());
    formulas[3][17] = '=R6*0';
    const existing = [
      doc({ id: 'r1', item: 'HK Electric · 電費', amount: 367, date: '2026-11-05', source: 'receipt', excel: { synced: true, sheet: 'NOV-2026', row: 6 } }),
      doc({ id: 'e1', item: 'Coco', amount: 88, source: 'excel', excel: { synced: true, sheet: 'NOV-2026', row: 7 } }),
      doc({ id: 'r2', item: 'Derived', amount: 50, source: 'receipt', excel: { synced: true, sheet: 'NOV-2026', row: 8 } }),
    ];
    const plan = planExcelImport({ sheet: 'NOV-2026', values, formulas, origin, layout, month: '2026-11', existing });
    expect(plan.updates).toEqual([{ id: 'r1', row: 6, patch: { amount: 400, date: '2026-11-08', note: 'corrected' } }]);
    expect(plan.creates).toEqual([]);
  });

  it('renames the vendor part of a receipt item but keeps the summary', () => {
    const values = [header, line({ Q: 'HKE', R: 367, V: 'r1' })];
    const existing = [doc({ id: 'r1', item: 'HK Electric · 電費', amount: 367, source: 'receipt' })];
    const plan = planExcelImport({ sheet: 'NOV-2026', values, origin, layout, month: '2026-11', existing });
    expect(plan.updates[0].patch).toEqual({ item: 'HKE · 電費' });
  });

  it('deletes excel-origin rows whose line is gone, reports others, flags unknown IDs', () => {
    const values = [header, line({ Q: 'Ghost', R: 10, V: 'nope' })];
    const existing = [
      doc({ id: 'e1', item: 'Coco', amount: 88, source: 'excel', excel: { synced: true, sheet: 'NOV-2026', row: 7 } }),
      doc({ id: 'e2', item: 'Other sheet', amount: 5, source: 'excel', excel: { synced: true, sheet: 'OCT-2026', row: 7 } }),
      doc({ id: 'r1', item: 'Receipt', amount: 20, source: 'receipt', excel: { synced: true, sheet: 'NOV-2026', row: 9 } }),
      doc({ id: 'm1', item: 'Never synced', amount: 30, source: 'manual' }),
    ];
    const plan = planExcelImport({ sheet: 'NOV-2026', values, origin, layout, month: '2026-11', existing });
    expect(plan.deletes.map((d) => d.id)).toEqual(['e1']);
    expect(plan.missing.map((m) => m.id)).toEqual(['r1']);
    expect(plan.unknownIds).toEqual([{ row: 6, id: 'nope', vendor: 'Ghost', amount: 10 }]);
    // the never-synced manual row is adoptable but nothing matched it
    expect(plan.adopts).toEqual([]);
  });

  it('helpers', () => {
    expect(cellDate(46330)).toBe('2026-11-04');
    expect(cellDate('5/11/2026')).toBe('2026-11-05');
    expect(cellDate('')).toBeNull();
    expect(sameVendor('taobao', 'Taobao · balloons')).toBe(true);
    expect(sameVendor('Rent', '租金')).toBe(false);
  });
});
