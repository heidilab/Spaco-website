/**
 * Excel 支出 → 網站 — server side of lib/excelExpenseImport (2026-12-06).
 * For every branch with a Financial Master chosen in 後台, read the
 * current and the previous month sheet, plan, and apply: new 'excel'
 * expenses (ID written back into V), adoptions, updates, deletes.
 * Time-budgeted; `dryRun` only reports.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin';
import { getReceiptsConfig, listWorksheetNames, getUsedRange, writeCell } from './msgraph';
import { findMonthSheet, detectMonthLayout, parseRangeAddress } from './receiptExtract';
import { planExcelImport, type ExcelImportPlan, type ImportLayout } from './excelExpenseImport';
import type { ExpenseRecord, OneDriveExcelTarget } from '@/types';

export interface ImportSheetResult {
  branchKey: string; month: string; sheet: string | null;
  plan?: ExcelImportPlan;
  applied?: { created: number; adopted: number; updated: number; deleted: number };
  error?: string;
}
export interface ImportSummary { dryRun: boolean; sheets: ImportSheetResult[]; stoppedEarly: boolean }

/** YYYY-MM of today and of the month before, Hong Kong time. */
export function importMonths(now = Date.now()): string[] {
  const hk = new Date(now + 8 * 3600 * 1000);
  const y = hk.getUTCFullYear(); const m = hk.getUTCMonth();
  const fmt = (yy: number, mm: number) => `${yy}-${String(mm + 1).padStart(2, '0')}`;
  return m === 0 ? [fmt(y, 0), fmt(y - 1, 11)] : [fmt(y, m), fmt(y, m - 1)];
}

function layoutFor(x: OneDriveExcelTarget, values: unknown[][], origin: { startCol: string; startRow: number }): ImportLayout | null {
  const detected = detectMonthLayout(values, origin);
  const base = detected || (x.vendorColumn && x.amountColumn
    ? { headerRow: x.headerRow || 5, vendorColumn: x.vendorColumn.toUpperCase(), amountColumn: x.amountColumn.toUpperCase() }
    : null);
  if (!base) return null;
  const pick = (saved: string | undefined, found: string | undefined) =>
    (saved === undefined ? found : saved.trim() ? saved.trim().toUpperCase() : undefined);
  return {
    ...base,
    dateColumn: pick(x.dateColumn, base.dateColumn),
    noteColumn: pick(x.noteColumn, base.noteColumn),
    idColumn: (x.idColumn || 'V').toUpperCase(),
  };
}

export async function runExcelExpenseImport(opts: { dryRun?: boolean; budgetMs?: number; months?: string[] } = {}): Promise<ImportSummary> {
  const deadlineAt = Date.now() + (opts.budgetMs ?? 40_000);
  const dryRun = opts.dryRun === true;
  const cfg = await getReceiptsConfig();
  const months = opts.months?.length ? opts.months : importMonths();
  const out: ImportSummary = { dryRun, sheets: [], stoppedEarly: false };
  const targets = Object.entries(cfg.excelByBranch || {})
    .filter(([, x]) => x?.itemId && (x.mode === 'month' || (!x.mode && x.vendorColumn)));
  const expenses = adminDb.collection('expenses');

  for (const [branchKey, x] of targets) {
    if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
    let names: string[];
    try { names = await listWorksheetNames(x.itemId); }
    catch (e) { out.sheets.push({ branchKey, month: months[0], sheet: null, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }); continue; }
    for (const month of months) {
      if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
      const sheet = findMonthSheet(names, month);
      if (!sheet) continue;                                      // that month's sheet is not created yet
      const res: ImportSheetResult = { branchKey, month, sheet };
      out.sheets.push(res);
      try {
        const used = await getUsedRange(x.itemId, sheet);
        const origin = parseRangeAddress(used.address);
        const layout = layoutFor(x, used.values, origin);
        if (!layout) { res.error = `「${sheet}」搵唔到 Vendor / Amount 標題`; continue; }
        const snap = await expenses.where('branchKey', '==', branchKey).where('month', '==', month).get();
        const existing = snap.docs.map((d) => ({ id: d.id, ...d.data() } as ExpenseRecord));
        const byId = new Map(existing.map((e) => [e.id, e]));
        // IDs on the sheet that belong to rows of another month (a receipt
        // whose date she corrected): fetch so they are not reported as unknown.
        const ii = layout.idColumn.charCodeAt(0) - origin.startCol.charCodeAt(0);
        const strangers = used.values
          .map((r) => String((r || [])[ii] ?? '').trim())
          .filter((id) => id && id !== 'SPACO ID' && !byId.has(id))
          .slice(0, 50);
        if (strangers.length) {
          const docs = await adminDb.getAll(...strangers.map((id) => expenses.doc(id)));
          for (const d of docs) if (d.exists) byId.set(d.id, { id: d.id, ...d.data() } as ExpenseRecord);
        }
        const plan = planExcelImport({ sheet, values: used.values, formulas: used.formulas, origin, layout, month, existing, byId });
        res.plan = plan;
        if (dryRun) continue;

        const applied = { created: 0, adopted: 0, updated: 0, deleted: 0 };
        res.applied = applied;
        const V = layout.idColumn;
        const hdr = (used.values[layout.headerRow - origin.startRow] || [])[ii];
        if ((plan.creates.length || plan.adopts.length) && (hdr === undefined || hdr === null || hdr === '')) {
          await writeCell(x.itemId, sheet, `${V}${layout.headerRow}`, 'SPACO ID').catch(() => {});
        }
        const stamp = () => ({ synced: true, syncedAt: FieldValue.serverTimestamp(), workbookId: x.itemId, sheet });
        for (const c of plan.creates) {
          if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
          const ref = expenses.doc();
          await ref.set({
            branchKey, month, date: c.date, item: c.vendor, amount: c.amount,
            ...(c.note ? { note: c.note } : {}),
            source: 'excel', createdBy: 'excel-import', createdAt: FieldValue.serverTimestamp(),
            excel: { ...stamp(), row: c.row },
          });
          await writeCell(x.itemId, sheet, `${V}${c.row}`, ref.id);
          applied.created++;
        }
        for (const a of plan.adopts) {
          if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
          await expenses.doc(a.id).set({ excel: { ...stamp(), row: a.row } }, { merge: true });
          await writeCell(x.itemId, sheet, `${V}${a.row}`, a.id);
          applied.adopted++;
        }
        for (const u of plan.updates) {
          if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
          await expenses.doc(u.id).set({
            ...u.patch, updatedAt: FieldValue.serverTimestamp(), updatedBy: 'excel-import',
            excel: { ...stamp(), row: u.row },
          }, { merge: true });
          applied.updated++;
        }
        for (const d of plan.deletes) {
          if (Date.now() > deadlineAt) { out.stoppedEarly = true; break; }
          await expenses.doc(d.id).delete();
          applied.deleted++;
        }
      } catch (e) {
        res.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      }
    }
  }
  await adminDb.doc('system/onedrive_receipts').set({
    excelImport: { lastRunAt: FieldValue.serverTimestamp(), dryRun, sheets: out.sheets.length, stoppedEarly: out.stoppedEarly,
      errors: out.sheets.filter((s) => s.error).map((s) => `${s.branchKey} ${s.month}: ${s.error}`).slice(0, 10) },
  }, { merge: true }).catch(() => {});
  return out;
}
