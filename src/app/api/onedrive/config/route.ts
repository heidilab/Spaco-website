import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { folderDelta, getReceiptsConfig, saveReceiptsConfig } from '@/lib/msgraph';
import { FieldValue } from 'firebase-admin/firestore';
import { mirrorEnv } from '@/lib/bookingMirrorSync';
import type { ExcelColumnKey, OneDriveBookingMirrorTarget, OneDriveExcelTarget, OneDriveReceiptsConfig } from '@/types';

export const runtime = 'nodejs';

const COLUMN_KEYS: ExcelColumnKey[] = ['id', 'date', 'branch', 'item', 'vendor', 'amount', 'category', 'note', 'reviewed', 'link'];

// POST /api/onedrive/config — save what Heidi picked. A newly chosen
// branch folder starts its delta from NOW (token=latest): files already in
// it are hers from before and are already in her Excel.
export async function POST(req: NextRequest) {
  const gate = await requireAdmin(req, 'staff');
  if (!gate.ok) return gate.res;
  let body: Partial<OneDriveReceiptsConfig> & {
    clearExcel?: boolean;
    excelForBranch?: { branchKey: string; excel: Partial<OneDriveExcelTarget> };
    clearExcelForBranch?: string;
    /** Booking mirror (2026-11-28): the workbook + first month for one branch. */
    bookingMirrorForBranch?: { branchKey: string; excel: { itemId: string; name?: string; path?: string }; fromMonth: string; idColumn?: string };
    clearBookingMirrorForBranch?: string;
    /** 單據同步暫停掣 (2026-11-29). */
    receiptsPaused?: boolean;
  };
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'bad json' }, { status: 400 }); }
  const current = await getReceiptsConfig();
  const patch: Partial<OneDriveReceiptsConfig> = {};
  try {
    if (Array.isArray(body.branchFolders)) {
      const folders = body.branchFolders
        .filter((b) => b && b.id && b.branchKey)
        .map((b) => ({ id: String(b.id), name: String(b.name || ''), path: String(b.path || ''), branchKey: String(b.branchKey) }));
      // One folder per branch; the same folder may serve several branches
      // only by mistake, so keep the last choice per branch key.
      const byBranch = new Map(folders.map((f) => [f.branchKey, f]));
      patch.branchFolders = Array.from(byBranch.values());
      const deltaLinks: Record<string, string> = {};
      for (const f of patch.branchFolders) {
        const existing = current.deltaLinks?.[f.id];
        deltaLinks[f.id] = existing || (await folderDelta(f.id, 'latest')).deltaLink;
      }
      patch.deltaLinks = deltaLinks;
      patch.lastScanError = '';
    }
    if (body.clearExcel) {
      await saveReceiptsConfig({ ...patch, excel: null as unknown as undefined });
      return NextResponse.json({ ok: true, config: await getReceiptsConfig() });
    }
    if (body.clearExcelForBranch) {
      const next = { ...(current.excelByBranch || {}) };
      delete next[body.clearExcelForBranch];
      patch.excelByBranch = next;
    }
    const letter = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z]{1,3}$/.test(v.trim()) ? v.trim().toUpperCase() : null);
    const parseTarget = (x: Partial<OneDriveExcelTarget>): OneDriveExcelTarget | string => {
      if (x.mode === 'month' || (!x.mode && !x.worksheet)) {
        // Her Financial Master layout: the month picks the sheet.
        const vendorColumn = letter(x.vendorColumn) || 'Q';
        const amountColumn = letter(x.amountColumn) || 'R';
        const idColumn = letter(x.idColumn) || 'V';
        if (vendorColumn === amountColumn) return 'vendor and amount columns must differ';
        if (idColumn === vendorColumn || idColumn === amountColumn) return 'SPACO ID column must be a column outside Vendor / Amount';
        // '' means "don't write"; a letter means that column; omitted = auto-detect.
        const optional = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : letter(v) || '');
        const dateColumn = optional(x.dateColumn); const noteColumn = optional(x.noteColumn);
        for (const c of [dateColumn, noteColumn]) if (c && (c === vendorColumn || c === amountColumn || c === idColumn)) return 'date / remarks column clashes with another column';
        return {
          itemId: String(x.itemId), name: String(x.name || ''), path: String(x.path || ''),
          mode: 'month', vendorColumn, amountColumn, idColumn,
          ...(dateColumn !== undefined ? { dateColumn } : {}), ...(noteColumn !== undefined ? { noteColumn } : {}),
          headerRow: Number(x.headerRow) >= 1 ? Math.floor(Number(x.headerRow)) : 5,
        };
      }
      const columns: Partial<Record<ExcelColumnKey, string>> = {};
      for (const k of COLUMN_KEYS) {
        const v = x.columns?.[k];
        if (typeof v === 'string' && /^[A-Za-z]{1,3}$/.test(v)) columns[k] = v.toUpperCase();
      }
      if (!columns.id) return 'id column required';
      if (!x.worksheet) return 'worksheet required';
      return {
        itemId: String(x.itemId), name: String(x.name || ''), path: String(x.path || ''), mode: 'sheet',
        worksheet: String(x.worksheet), ...(x.table ? { table: String(x.table) } : {}),
        headerRow: Number(x.headerRow) >= 1 ? Math.floor(Number(x.headerRow)) : 1, columns,
      };
    };
    if (body.excelForBranch && body.excelForBranch.branchKey && body.excelForBranch.excel?.itemId) {
      const t = parseTarget(body.excelForBranch.excel);
      if (typeof t === 'string') return NextResponse.json({ error: t }, { status: 400 });
      patch.excelByBranch = { ...(patch.excelByBranch || current.excelByBranch || {}), [String(body.excelForBranch.branchKey)]: t };
    }
    if (body.clearBookingMirrorForBranch) {
      const next = { ...(current.bookingMirror || {}) };
      delete next[body.clearBookingMirrorForBranch];
      patch.bookingMirror = next;
    }
    if (body.bookingMirrorForBranch?.branchKey && body.bookingMirrorForBranch.excel?.itemId) {
      const m = body.bookingMirrorForBranch;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(m.fromMonth))) return NextResponse.json({ error: 'fromMonth must be YYYY-MM' }, { status: 400 });
      const idColumn = letter(m.idColumn) || 'V';
      const target: OneDriveBookingMirrorTarget = {
        itemId: String(m.excel.itemId), name: String(m.excel.name || ''), path: String(m.excel.path || ''),
        fromMonth: String(m.fromMonth), env: mirrorEnv(), idColumn, chosenAt: FieldValue.serverTimestamp(),
      };
      patch.bookingMirror = { ...(patch.bookingMirror || current.bookingMirror || {}), [String(m.branchKey)]: target };
    }
    if (typeof body.receiptsPaused === 'boolean') {
      patch.receiptsPaused = body.receiptsPaused;
      patch.receiptsPausedAt = body.receiptsPaused ? FieldValue.serverTimestamp() : null;
    }
    if (body.excel && body.excel.itemId) {
      const t = parseTarget(body.excel);
      if (typeof t === 'string') return NextResponse.json({ error: t }, { status: 400 });
      patch.excel = t;
    }
    await saveReceiptsConfig(patch);
    const saved = await getReceiptsConfig();
    const safe: Partial<OneDriveReceiptsConfig> = { ...saved };
    delete safe.deltaLinks;
    return NextResponse.json({ ok: true, config: safe });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'save failed' }, { status: 502 });
  }
}
