'use client';

// OneDrive 單據連結 (2026-11) — Heidi connects her personal OneDrive once,
// picks one folder per branch (they live in different places in her
// drive; month sub-folders inside are read automatically) and each
// branch's Financial Master workbook. Rows land on the month's own sheet
// (NOV-2026 …) in the Expenses block — the month decides the sheet, so
// nothing is picked by hand. From then on /api/cron/onedrive-receipts
// reads every new file into 支出管理.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocale } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { adminApiFetch } from '@/lib/adminApiFetch';
import type { OneDriveReceiptsConfig, BookingMirrorMonthState } from '@/types';
import {
  Cloud, Link2, Unlink, Loader2, Folder, FolderOpen, FileSpreadsheet, ChevronRight, Check, RefreshCw,
  AlertTriangle, ExternalLink, X, ToggleLeft, ToggleRight,
} from 'lucide-react';

interface Branch { key: string; zh: string; en: string }
interface RecentFile {
  id: string; name: string; folderPath?: string; status: string; branchKey?: string; error?: string;
  expenseId?: string; webUrl?: string; queuedAt?: string; processedAt?: string; fileDeleted?: boolean;
}
interface MirrorBranchState { lastRunAt?: string | null; lastError?: string; months: Record<string, BookingMirrorMonthState & { at?: string | null }> }
interface Status {
  configured: boolean;
  mirror: Record<string, MirrorBranchState>;
  env: string;
  connection: { connected: boolean; email?: string; name?: string; connectedAt?: string };
  branches: Branch[];
  recent: RecentFile[];
  config: Omit<OneDriveReceiptsConfig, 'deltaLinks'> & { lastScanAt?: string | null; receiptsPausedAt?: string | null };
}
interface BrowseItem { id: string; name: string; isFolder: boolean; isExcel: boolean; childCount: number; size: number; path: string }
interface BrowseState { item: { id: string; name: string; path: string; parentId: string | null }; children: BrowseItem[] }
interface MonthLayout { headerRow: number; vendorColumn: string; amountColumn: string; dateColumn?: string; noteColumn?: string }
interface WorkbookMeta {
  worksheets: Array<{ id: string; name: string; headers: string[]; usedAddress?: string; monthLayout?: MonthLayout }>;
  tables: Array<{ id: string; name: string; worksheet: string; address: string; columns: string[] }>;
}

/** Sheet names that look like a month (NOV-2026, Nov 2026, 2026-11 …). */
const MONTHISH = /^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_-]*\d{2,4}|\d{4}[\s_-]*(?:\d{2}|[a-z]{3,9})|\d{2}[\s_-]*\d{4})$/i;

function fmtTime(iso?: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-HK', { timeZone: 'Asia/Hong_Kong', hour12: false });
}

export default function OneDrivePage() {
  const locale = useLocale() as 'zh' | 'en';
  const zh = locale === 'zh';
  const { user, hasPermission } = useAuth();
  const canAccess = hasPermission('staff');
  const search = useSearchParams();

  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{ dryRun: boolean; text: string } | null>(null);

  // Folder / file browser
  const [browseMode, setBrowseMode] = useState<'folder' | 'excel' | 'mirror' | null>(null);
  const [browse, setBrowse] = useState<BrowseState | null>(null);
  const [browseBusy, setBrowseBusy] = useState(false);
  const [crumbs, setCrumbs] = useState<Array<{ id: string; name: string }>>([{ id: 'root', name: 'OneDrive' }]);

  // Which branch the folder browser is choosing for.
  const [folderForBranch, setFolderForBranch] = useState<string | null>(null);

  // Excel draft — for one branch at a time (her month-sheet layout).
  const [excelPick, setExcelPick] = useState<{ branchKey: string; itemId: string; name: string; path: string } | null>(null);
  const [meta, setMeta] = useState<WorkbookMeta | null>(null);
  const [headerRow, setHeaderRow] = useState(5);
  const [vendorCol, setVendorCol] = useState('Q');
  const [amountCol, setAmountCol] = useState('R');
  const [idCol, setIdCol] = useState('V');
  const [dateCol, setDateCol] = useState('A');
  const [noteCol, setNoteCol] = useState('U');

  // Booking mirror (2026-11-28) — workbook + first month per branch.
  const [mirrorPick, setMirrorPick] = useState<{ branchKey: string; itemId: string; name: string; path: string } | null>(null);
  const [mirrorFrom, setMirrorFrom] = useState(() => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7));
  const [mirrorResult, setMirrorResult] = useState<string | null>(null);

  const say = (kind: 'ok' | 'err', text: string) => { setFlash({ kind, text }); setTimeout(() => setFlash(null), 6000); };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminApiFetch('/api/onedrive/status');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setStatus(data);
    } catch (e) {
      say('err', e instanceof Error ? e.message : 'load failed');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { if (canAccess && user) load(); }, [canAccess, user, load]);

  useEffect(() => {
    const err = search.get('error');
    const connected = search.get('connected');
    if (err) say('err', (zh ? '連接失敗：' : 'Connect failed: ') + err);
    else if (connected) say('ok', zh ? '✓ OneDrive 已連接' : '✓ OneDrive connected');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openBrowser(mode: 'folder' | 'excel' | 'mirror', branchKey?: string) {
    setBrowseMode(mode);
    setFolderForBranch(branchKey || null);
    setCrumbs([{ id: 'root', name: 'OneDrive' }]);
    await goTo('root');
  }
  async function goTo(itemId: string) {
    setBrowseBusy(true);
    try {
      const res = await adminApiFetch(`/api/onedrive/browse?itemId=${encodeURIComponent(itemId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setBrowse(data);
    } catch (e) {
      say('err', e instanceof Error ? e.message : 'browse failed');
    } finally { setBrowseBusy(false); }
  }
  async function enter(item: BrowseItem) {
    setCrumbs((c) => [...c, { id: item.id, name: item.name }]);
    await goTo(item.id);
  }
  async function crumbTo(idx: number) {
    const c = crumbs.slice(0, idx + 1);
    setCrumbs(c);
    await goTo(c[c.length - 1].id);
  }

  async function saveConfig(body: Record<string, unknown>, okText: string) {
    const res = await adminApiFetch('/api/onedrive/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    say('ok', okText);
    await load();
  }

  /** Assign the folder currently open in the browser to `folderForBranch`. */
  async function chooseCurrentFolder() {
    if (!browse || browse.item.id === 'root' || !folderForBranch || !status) return;
    setBusy('folder');
    try {
      const others = (status.config.branchFolders || []).filter((b) => b.branchKey !== folderForBranch);
      const branchFolders = [...others, { id: browse.item.id, name: browse.item.name, path: browse.item.path, branchKey: folderForBranch }];
      await saveConfig({ branchFolders },
        zh ? '✓ 已設定分店資料夾，由而家開始上載嘅新檔案會自動入帳（月份子資料夾一樣會讀）' : '✓ Branch folder set — files uploaded from now on are read automatically (month sub-folders included)');
      setBrowseMode(null); setFolderForBranch(null);
    } catch (e) { say('err', e instanceof Error ? e.message : 'save failed'); } finally { setBusy(null); }
  }

  async function removeBranchFolder(branchKey: string) {
    if (!status) return;
    if (!confirm(zh ? '取消呢間舖嘅資料夾？已入帳嘅支出唔會刪。' : 'Remove this branch folder? Existing expenses stay.')) return;
    setBusy('folder');
    try {
      await saveConfig({ branchFolders: (status.config.branchFolders || []).filter((b) => b.branchKey !== branchKey) }, zh ? '已取消' : 'Removed');
    } catch (e) { say('err', e instanceof Error ? e.message : 'save failed'); } finally { setBusy(null); }
  }

  async function pickExcel(item: BrowseItem) {
    if (!folderForBranch) return;
    const branchKey = folderForBranch;
    if (browseMode === 'mirror') {
      const saved = status?.config.bookingMirror?.[branchKey];
      setMirrorPick({ branchKey, itemId: item.id, name: item.name, path: item.path });
      if (saved?.fromMonth) setMirrorFrom(saved.fromMonth);
      setBrowseMode(null);
      return;
    }
    setExcelPick({ branchKey, itemId: item.id, name: item.name, path: item.path });
    setBrowseMode(null);
    setMeta(null);
    setBusy('meta');
    try {
      const res = await adminApiFetch(`/api/onedrive/excel-meta?itemId=${encodeURIComponent(item.id)}`);
      const data: WorkbookMeta & { error?: string } = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      setMeta(data);
      // Prefer the layout found on a month sheet; else what she saved last time; else her usual Q/R row 5.
      const saved = status?.config.excelByBranch?.[branchKey];
      const found = data.worksheets.find((w) => w.monthLayout && MONTHISH.test(w.name))?.monthLayout
        || data.worksheets.find((w) => w.monthLayout)?.monthLayout;
      const same = saved && saved.itemId === item.id;
      if (found) { setHeaderRow(found.headerRow); setVendorCol(found.vendorColumn); setAmountCol(found.amountColumn); }
      else if (same && saved.vendorColumn) { setHeaderRow(saved.headerRow || 5); setVendorCol(saved.vendorColumn); setAmountCol(saved.amountColumn || 'R'); }
      else { setHeaderRow(5); setVendorCol('Q'); setAmountCol('R'); }
      setIdCol(same && saved.idColumn ? saved.idColumn : 'V');
      setDateCol(same && saved.dateColumn !== undefined ? saved.dateColumn : (found?.dateColumn ?? 'A'));
      setNoteCol(same && saved.noteColumn !== undefined ? saved.noteColumn : (found?.noteColumn ?? 'U'));
    } catch (e) { say('err', e instanceof Error ? e.message : 'workbook read failed'); } finally { setBusy(null); }
  }

  const monthSheets = useMemo(() => (meta?.worksheets || []).filter((w) => MONTHISH.test(w.name)), [meta]);
  const detectedOn = useMemo(() => (meta?.worksheets || []).filter((w) => w.monthLayout).map((w) => w.name), [meta]);

  async function saveExcel() {
    if (!excelPick) return;
    const L = /^[A-Za-z]{1,3}$/;
    if (!L.test(vendorCol) || !L.test(amountCol) || !L.test(idCol) || (dateCol && !L.test(dateCol)) || (noteCol && !L.test(noteCol))) { say('err', zh ? '欄位請填英文字母（例如 Q）' : 'Columns must be letters (e.g. Q)'); return; }
    setBusy('excel');
    try {
      const { branchKey, ...file } = excelPick;
      await saveConfig({ excelForBranch: { branchKey, excel: { ...file, mode: 'month', headerRow, vendorColumn: vendorCol.toUpperCase(), amountColumn: amountCol.toUpperCase(), idColumn: idCol.toUpperCase(), dateColumn: dateCol.trim().toUpperCase(), noteColumn: noteCol.trim().toUpperCase() } } },
        zh ? '✓ Excel 已連結，呢間舖嘅新單據會寫入對應月份嗰張 sheet' : '✓ Excel linked — this branch\'s new receipts go onto the matching month sheet');
      setExcelPick(null); setMeta(null);
    } catch (e) { say('err', e instanceof Error ? e.message : 'save failed'); } finally { setBusy(null); }
  }

  async function clearExcel(branchKey: string) {
    if (!confirm(zh ? '取消呢間舖嘅 Excel 同步？已寫入嘅行唔會刪除。' : 'Stop syncing this branch to Excel? Existing rows stay.')) return;
    setBusy('excel');
    try { await saveConfig({ clearExcelForBranch: branchKey }, zh ? '已取消 Excel 同步' : 'Excel sync removed'); }
    catch (e) { say('err', e instanceof Error ? e.message : 'failed'); } finally { setBusy(null); }
  }

  async function saveMirror() {
    if (!mirrorPick) return;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mirrorFrom)) { say('err', zh ? '請揀由邊個月開始（YYYY-MM）' : 'Pick the first month (YYYY-MM)'); return; }
    setBusy('mirror');
    try {
      const { branchKey, ...file } = mirrorPick;
      await saveConfig({ bookingMirrorForBranch: { branchKey, excel: file, fromMonth: mirrorFrom } },
        zh ? '✓ 已設定。按「預覽」睇會寫啲乜，再按「立即鏡像」開始；之後每 15 分鐘自動更新。' : '✓ Saved. Use Preview to see what would be written, then Mirror now; it refreshes every 15 min after that.');
      setMirrorPick(null);
    } catch (e) { say('err', e instanceof Error ? e.message : 'save failed'); } finally { setBusy(null); }
  }

  async function clearMirror(branchKey: string) {
    if (!confirm(zh ? '停止呢間舖嘅 booking 鏡像？Excel 已寫入嘅行會留低。' : 'Stop mirroring this branch? Rows already in Excel stay.')) return;
    setBusy('mirror');
    try { await saveConfig({ clearBookingMirrorForBranch: branchKey }, zh ? '已停止鏡像' : 'Mirror stopped'); }
    catch (e) { say('err', e instanceof Error ? e.message : 'failed'); } finally { setBusy(null); }
  }

  function describeMonth(m: { month: string; sheet?: string; bookings: number; changed: number; insertedRows: number; unmatchedHand: Array<{ row: number; date: string | null; time: string }>; error?: string; partial?: boolean; applied?: number; ops?: number }, dry: boolean): string {
    if (m.error) return `${m.month}：${m.error}`;
    const bits = [zh ? `${m.bookings} 個 booking` : `${m.bookings} bookings`];
    bits.push(dry ? (zh ? `會改 ${m.changed} 個` : `${m.changed} to write`) : (zh ? `改咗 ${m.changed} 個` : `${m.changed} written`));
    if (m.insertedRows) bits.push(dry ? (zh ? `會插入 ${m.insertedRows} 行` : `${m.insertedRows} rows to insert`) : (zh ? `插入咗 ${m.insertedRows} 行` : `${m.insertedRows} rows inserted`));
    if (m.unmatchedHand.length) bits.push((zh ? `手打對唔上 ${m.unmatchedHand.length} 行：` : `${m.unmatchedHand.length} hand-typed lines not on the site: `) + m.unmatchedHand.map((h) => `${zh ? '第' : 'row '}${h.row}${zh ? '行' : ''} ${h.date || '?'} ${h.time}`).join('、'));
    if (!dry && typeof m.applied === 'number' && typeof m.ops === 'number' && m.ops > 0) bits.push(zh ? `寫入 ${m.applied}/${m.ops} 步` : `${m.applied}/${m.ops} steps written`);
    if (m.partial) bits.push(zh ? '（未寫完，下次自動繼續）' : '(unfinished — continues next run)');
    return `${m.sheet || m.month}：${bits.join(' · ')}`;
  }

  /** 「預覽」: dry run — nothing written. */
  async function previewMirror(branchKey: string) {
    setBusy(`mirror-preview-${branchKey}`); setMirrorResult(null);
    try {
      const res = await adminApiFetch(`/api/onedrive/mirror-preview?branchKey=${encodeURIComponent(branchKey)}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || res.statusText);
      if (d.skipped) { setMirrorResult(zh ? `略過：${d.skipped}` : `Skipped: ${d.skipped}`); return; }
      const name = status?.branches.find((b) => b.key === branchKey);
      setMirrorResult(`${zh ? '預覽（未寫）' : 'Preview (nothing written)'} · ${zh ? name?.zh : name?.en}${d.path ? `（${d.path}）` : ''}\n` + (d.months as Parameters<typeof describeMonth>[0][]).map((m) => describeMonth(m, true)).join('\n'));
    } catch (e) { setMirrorResult((zh ? '錯誤：' : 'Error: ') + (e instanceof Error ? e.message : 'failed')); }
    finally { setBusy(null); }
  }

  /** 「立即鏡像」: the cron's run, relayed while the server says partial. */
  async function runMirror(branchKey?: string) {
    setBusy(`mirror-run-${branchKey || 'all'}`); setMirrorResult(null);
    const lines: string[] = [];
    try {
      for (let round = 1; round <= 6; round++) {
        const res = await adminApiFetch('/api/onedrive/mirror-run', { method: 'POST', body: JSON.stringify(branchKey ? { branchKey } : {}) });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || res.statusText);
        if (d.skipped) { setMirrorResult(zh ? `略過：${d.skipped}` : `Skipped: ${d.skipped}`); return; }
        for (const b of d.branches as Array<{ branchKey: string; error?: string; path?: string; months: Parameters<typeof describeMonth>[0][] }>) {
          const name = status?.branches.find((x) => x.key === b.branchKey);
          lines.push(`${zh ? name?.zh : name?.en}${b.path ? `（${b.path}）` : ''}${b.error ? `：${b.error}` : ''}`);
          for (const m of b.months) lines.push('  ' + describeMonth(m, false));
        }
        setMirrorResult(lines.join('\n'));
        await load();
        if (!d.partial) break;
        lines.push(zh ? '  …繼續' : '  …continuing');
      }
    } catch (e) { setMirrorResult((zh ? '錯誤：' : 'Error: ') + (e instanceof Error ? e.message : 'failed')); }
    finally { setBusy(null); }
  }

  async function connect() {
    setBusy('connect');
    try {
      const res = await adminApiFetch('/api/onedrive/auth');
      const data = await res.json();
      if (!res.ok || !data.url) throw new Error(data.error || 'no url');
      window.location.href = data.url;
    } catch (e) { say('err', e instanceof Error ? e.message : 'failed'); setBusy(null); }
  }
  async function disconnect() {
    if (!confirm(zh ? '確定中斷 OneDrive 連接？自動入帳會停止，已入帳嘅支出不受影響。' : 'Disconnect OneDrive? Auto-ingest stops; existing expenses stay.')) return;
    setBusy('disconnect');
    try { await adminApiFetch('/api/onedrive/disconnect', { method: 'POST' }); say('ok', zh ? '已中斷連接' : 'Disconnected'); await load(); }
    finally { setBusy(null); }
  }
  /** 「立即同步」: one request reads ~2 files inside Vercel's 60 s, so keep
   *  calling while the server says files are still waiting (≤ 8 rounds). */
  async function syncNow() {
    setBusy('sync'); setSyncResult(null);
    let processed = 0; let queued = 0; let seen = 0; let failed = 0; let remaining = 0;
    try {
      for (let round = 1; round <= 8; round++) {
        const res = await adminApiFetch('/api/onedrive/sync', { method: 'POST' });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || res.statusText);
        if (d.skipped === 'paused') { setSyncResult(zh ? '單據同步已暫停，開返個掣先會讀。' : 'Receipt sync is paused — switch it back on first.'); return; }
        if (d.skipped) { setSyncResult(zh ? `略過：${d.skipped}` : `Skipped: ${d.skipped}`); return; }
        if (d.error) { setSyncResult((zh ? '錯誤：' : 'Error: ') + d.error); return; }
        if (round === 1) { seen = d.scan?.seen ?? 0; queued = d.scan?.queued ?? 0; }
        processed += d.process?.processed ?? 0; failed += d.process?.errors?.length ?? 0;
        remaining = d.process?.remaining ?? 0;
        setSyncResult(zh
          ? `掃描 ${seen} 項變動，新排隊 ${queued} 個檔案，已讀入 ${processed} 張單據${failed ? `，${failed} 個失敗` : ''}${remaining ? `，仲有 ${remaining} 張讀緊…` : ''}`
          : `Scanned ${seen} changes, queued ${queued}, read ${processed} receipts${failed ? `, ${failed} failed` : ''}${remaining ? `, ${remaining} still to go…` : ''}`);
        await load();
        if (!remaining) break;
      }
      if (remaining) setSyncResult((s) => (s || '') + (zh ? '（其餘會喺 15 分鐘內自動繼續）' : ' (the rest continue automatically within 15 min)'));
    } catch (e) { setSyncResult((zh ? '錯誤：' : 'Error: ') + (e instanceof Error ? e.message : 'failed')); }
    finally { setBusy(null); }
  }

  /** 單據同步暫停掣 (2026-11-29): stops the cron and 「立即同步」 without
   *  touching folders / Excel settings. Files added while paused are read
   *  once it is switched back on (the folder delta is not advanced). */
  async function togglePause() {
    const paused = cfg?.receiptsPaused === true;
    if (!paused && !confirm(zh
      ? '暫停單據同步？暫停期間新上載嘅單據唔會自動入帳，亦唔會寫入 Excel。開返個掣之後，暫停期間上載嘅單據會一併補讀。'
      : 'Pause receipt sync? New files are not read or written to Excel while paused; they are caught up once you switch it back on.')) return;
    if (paused && !confirm(zh
      ? '開返單據同步？暫停期間上載到資料夾嘅單據會喺下次掃描（15 分鐘內）一併讀入。'
      : 'Resume receipt sync? Files uploaded during the pause are read on the next scan (within 15 min).')) return;
    setBusy('pause'); setSyncResult(null);
    try { await saveConfig({ receiptsPaused: !paused }, paused ? (zh ? '✓ 單據同步已開返' : '✓ Receipt sync resumed') : (zh ? '✓ 單據同步已暫停' : '✓ Receipt sync paused')); }
    catch (e) { say('err', e instanceof Error ? e.message : 'failed'); }
    finally { setBusy(null); }
  }

  /** Excel 支出 → 網站 (2026-12-06): read the hand-typed Expenses lines of
   *  every branch's current + previous month sheet into 支出管理. `dryRun`
   *  lists what would happen; the cron does the same every 15 min. */
  async function importExcel(dryRun: boolean) {
    if (!dryRun && !confirm(zh
      ? '即刻將每間舖 Excel 本月同上月 sheet 入面手打嘅支出行讀入支出管理？（之後每 15 分鐘會自動做）'
      : 'Read the hand-typed expense lines of this and last month into Expenses now? (It then runs every 15 min.)')) return;
    setBusy(dryRun ? 'import-preview' : 'import'); setImportResult(null);
    try {
      const res = await adminApiFetch('/api/onedrive/excel-import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || res.statusText);
      const names = status?.branches || [];
      const bn = (k: string) => names.find((b) => b.key === k)?.[zh ? 'zh' : 'en'] || k;
      const money = (n: number) => `$${Math.round(n).toLocaleString()}`;
      const lines: string[] = [];
      for (const sh of d.sheets || []) {
        const head = `${bn(sh.branchKey)}「${sh.sheet || sh.month}」`;
        if (sh.error) { lines.push(`${head}：${zh ? '錯誤' : 'error'} ${sh.error}`); continue; }
        const p = sh.plan || { creates: [], adopts: [], updates: [], deletes: [], missing: [], unknownIds: [] };
        const parts: string[] = [];
        if (p.creates.length) parts.push((zh ? `新讀入 ${p.creates.length} 行：` : `new ${p.creates.length}: `) + p.creates.map((c: { vendor: string; amount: number; row: number }) => `${c.vendor} ${money(c.amount)}（${zh ? '第' : 'row '}${c.row}${zh ? ' 行' : ''}）`).join('、'));
        if (p.adopts.length) parts.push((zh ? `對上網站已有嘅 ${p.adopts.length} 行：` : `matched ${p.adopts.length}: `) + p.adopts.map((c: { vendor: string; amount: number }) => `${c.vendor} ${money(c.amount)}`).join('、'));
        if (p.updates.length) parts.push((zh ? `Excel 改咗 ${p.updates.length} 行` : `${p.updates.length} edited in Excel`));
        if (p.deletes.length) parts.push((zh ? `Excel 刪咗 ${p.deletes.length} 行（網站會跟住刪）：` : `${p.deletes.length} removed in Excel (deleted here too): `) + p.deletes.map((c: { item: string; amount: number }) => `${c.item} ${money(c.amount)}`).join('、'));
        if (p.missing.length) parts.push((zh ? `${p.missing.length} 行網站單據喺 Excel 搵唔到（唔會刪）：` : `${p.missing.length} site rows missing in Excel (kept): `) + p.missing.map((c: { item: string; amount: number }) => `${c.item} ${money(c.amount)}`).join('、'));
        if (p.unknownIds.length) parts.push(zh ? `${p.unknownIds.length} 行有 SPACO ID 但網站冇呢筆` : `${p.unknownIds.length} lines carry an ID the site does not know`);
        lines.push(`${head}：${parts.length ? parts.join('；') : (zh ? '冇變動' : 'nothing to do')}${sh.applied ? (zh ? `（已做：新 ${sh.applied.created}、對上 ${sh.applied.adopted}、改 ${sh.applied.updated}、刪 ${sh.applied.deleted}）` : ` (done: ${sh.applied.created} new, ${sh.applied.adopted} matched, ${sh.applied.updated} edited, ${sh.applied.deleted} deleted)`) : ''}`);
      }
      if (!lines.length) lines.push(zh ? '冇搵到本月／上月嘅 sheet，或者未揀 Excel。' : 'No sheet for this or last month, or no workbook chosen.');
      if (d.stoppedEarly) lines.push(zh ? '（時間到，未做完嘅會喺下次自動繼續）' : '(ran out of time — the rest continues on the next run)');
      setImportResult({ dryRun, text: lines.join('\n') });
      if (!dryRun) await load();
    } catch (e) { setImportResult({ dryRun, text: (zh ? '錯誤：' : 'Error: ') + (e instanceof Error ? e.message : 'failed') }); }
    finally { setBusy(null); }
  }

  /** 「重寫 Excel」: move every receipt line to where the current rule puts
   *  it (bottom-up since 2026-11-16). Relays like syncNow. */
  async function rewriteExcel() {
    if (!confirm(zh ? '將所有單據行喺 Excel 清走再按而家嘅規則重寫（由底部向上疊）？你手動入嘅行唔會郁。' : 'Clear every receipt line in Excel and write it again under the current rule (bottom-up)? Hand-typed lines are not touched.')) return;
    setBusy('rewrite'); setSyncResult(null);
    let done = 0; let errors: string[] = [];
    try {
      for (let round = 1; round <= 10; round++) {
        const res = await adminApiFetch('/api/onedrive/excel-rewrite', { method: 'POST' });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || res.statusText);
        done += d.done || 0; errors = errors.concat(d.errors || []);
        setSyncResult(zh ? `已重寫 ${done} 行${d.remaining ? `，仲有 ${d.remaining} 行…` : ''}${errors.length ? `，${errors.length} 行失敗：${errors.join('；')}` : ''}` : `Rewrote ${done} lines${d.remaining ? `, ${d.remaining} to go…` : ''}${errors.length ? `, ${errors.length} failed: ${errors.join('; ')}` : ''}`);
        if (!d.remaining) break;
      }
    } catch (e) { setSyncResult((zh ? '錯誤：' : 'Error: ') + (e instanceof Error ? e.message : 'failed')); }
    finally { setBusy(null); }
  }

  if (!canAccess) return <div className="text-center py-20 text-ink-soft">{zh ? '無權限存取' : 'Access Denied'}</div>;

  const connected = status?.connection.connected === true;
  const cfg = status?.config;
  const paused = cfg?.receiptsPaused === true;
  const btn = 'text-xs flex items-center gap-1 px-3 py-2 rounded-lg border border-charcoal/15 bg-white hover:bg-cream disabled:opacity-50';
  const inputCls = 'px-2.5 py-1.5 rounded-lg border border-charcoal/15 text-sm bg-white';
  const statusLabel: Record<string, { zh: string; en: string; cls: string }> = {
    queued: { zh: '排隊中', en: 'Queued', cls: 'bg-sky-50 text-sky-700' },
    done: { zh: '已入帳', en: 'Done', cls: 'bg-emerald-50 text-emerald-700' },
    error: { zh: '失敗', en: 'Error', cls: 'bg-rose-50 text-rose-700' },
    skipped: { zh: '略過', en: 'Skipped', cls: 'bg-gray-100 text-gray-600' },
    no_branch: { zh: '未知分店', en: 'No branch', cls: 'bg-amber-50 text-amber-700' },
  };

  const browserPanel = browseMode ? (
            <div className="glass-card p-5 border-2 border-pink/30">
              <div className="flex items-center gap-2 mb-3 text-sm flex-wrap">
                <span className="font-semibold">{browseMode === 'folder'
                  ? (zh ? `揀「${status?.branches.find((b) => b.key === folderForBranch)?.zh || ''}」嘅單據資料夾` : `Choose receipts folder for ${status?.branches.find((b) => b.key === folderForBranch)?.en || ''}`)
                  : browseMode === 'mirror'
                    ? (zh ? `揀「${status?.branches.find((b) => b.key === folderForBranch)?.zh || ''}」嘅 booking 鏡像 Excel 檔（測試請揀 COPY）` : `Choose the booking-mirror workbook for ${status?.branches.find((b) => b.key === folderForBranch)?.en || ''} (a COPY while testing)`)
                    : (zh ? `揀「${status?.branches.find((b) => b.key === folderForBranch)?.zh || ''}」嘅 Excel 檔` : `Choose workbook for ${status?.branches.find((b) => b.key === folderForBranch)?.en || ''}`)}</span>
                <span className="text-ink-soft">·</span>
                {crumbs.map((c, i) => (
                  <span key={c.id} className="flex items-center gap-1">
                    {i > 0 && <ChevronRight size={12} className="text-ink-soft" />}
                    <button onClick={() => crumbTo(i)} className={`hover:text-pink ${i === crumbs.length - 1 ? 'font-medium' : 'text-ink-soft'}`}>{c.name}</button>
                  </span>
                ))}
                <button onClick={() => setBrowseMode(null)} className="ml-auto text-ink-soft hover:text-rose-600"><X size={16} /></button>
              </div>
              {browseBusy || !browse ? (
                <p className="text-xs text-ink-soft flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> …</p>
              ) : (
                <div className="space-y-1 max-h-80 overflow-auto">
                  {browse.children.length === 0 && <p className="text-xs text-ink-soft italic">{zh ? '空資料夾' : 'Empty folder'}</p>}
                  {browse.children.map((c) => (
                    <div key={c.id} className="flex items-center gap-2 text-sm">
                      {c.isFolder ? (
                        <button onClick={() => enter(c)} className="flex-1 flex items-center gap-2 text-left px-2 py-1.5 rounded-lg hover:bg-cream">
                          <Folder size={14} className="text-amber-500" /> <span className="truncate">{c.name}</span>
                          <span className="text-[11px] text-ink-soft ml-auto">{c.childCount}</span><ChevronRight size={12} className="text-ink-soft" />
                        </button>
                      ) : browseMode === 'excel' || browseMode === 'mirror' ? (
                        <button onClick={() => pickExcel(c)} className="flex-1 flex items-center gap-2 text-left px-2 py-1.5 rounded-lg hover:bg-emerald-50">
                          <FileSpreadsheet size={14} className="text-emerald-600" /> <span className="truncate">{c.name}</span>
                          <span className="text-[11px] text-pink ml-auto">{zh ? '選用' : 'Use'}</span>
                        </button>
                      ) : (
                        <span className="flex-1 flex items-center gap-2 px-2 py-1.5 text-ink-soft/60"><FileSpreadsheet size={14} /> {c.name}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {browseMode === 'folder' && browse && browse.item.id !== 'root' && (
                <button onClick={chooseCurrentFolder} disabled={busy === 'folder'} className="btn-primary text-xs mt-3 flex items-center gap-1">
                  {busy === 'folder' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} {zh ? `選用「${browse.item.name}」做${status?.branches.find((b) => b.key === folderForBranch)?.zh || ''}嘅單據資料夾` : `Use "${browse.item.name}" for ${status?.branches.find((b) => b.key === folderForBranch)?.en || ''}`}
                </button>
              )}
            </div>
  ) : null;

  return (
    <div className="max-w-5xl">
      <div className="mb-6">
        <span className="chip mb-3"><Cloud size={12} className="text-pink" /> OneDrive</span>
        <h1 className="text-heading font-display"><span className="text-gradient-pink">{zh ? 'OneDrive 單據連結' : 'OneDrive receipts'}</span></h1>
        <p className="text-ink-soft mt-2 text-sm max-w-2xl">
          {zh
            ? '單據放入 OneDrive 分店資料夾 → 每 15 分鐘自動讀取 → 入支出管理（未核數）→ 同步寫入你 Financial Master 對應月份嗰張 sheet。喺支出管理改數或刪除，Excel 同一行會跟住改。'
            : 'Drop receipts into the chosen OneDrive folder → read every 15 min → 支出管理 rows (unreviewed) → mirrored into your own Excel. Edits in 支出管理 update the same Excel row.'}
        </p>
      </div>

      {flash && (
        <div className={`mb-4 px-3 py-2 rounded-xl text-sm ${flash.kind === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{flash.text}</div>
      )}
      {loading && !status ? (
        <p className="text-ink-soft py-10 flex items-center gap-2"><Loader2 size={16} className="animate-spin" /> Loading…</p>
      ) : status && (
        <div className="space-y-5">
          {/* 1. Connection */}
          <div className="glass-card p-6">
            <h2 className="font-bold mb-3">{zh ? '1 · 連接 Microsoft 帳戶' : '1 · Connect Microsoft account'}</h2>
            {!status.configured ? (
              <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 flex gap-2">
                <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                <div>
                  {zh
                    ? '未設定 Microsoft 應用程式。要先喺 Azure 開一個免費 App registration，再喺 Vercel 加 MS_OAUTH_CLIENT_ID 同 MS_OAUTH_CLIENT_SECRET 兩個環境變數。'
                    : 'Microsoft app not configured. Create a free Azure App registration and set MS_OAUTH_CLIENT_ID / MS_OAUTH_CLIENT_SECRET in Vercel.'}
                </div>
              </div>
            ) : connected ? (
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <span className="inline-flex items-center gap-1 text-emerald-700"><Check size={14} /> {zh ? '已連接' : 'Connected'}</span>
                <span className="text-ink-soft">{status.connection.name}{status.connection.email ? ` · ${status.connection.email}` : ''}</span>
                {status.connection.connectedAt && <span className="text-xs text-ink-soft">{zh ? '自 ' : 'since '}{fmtTime(status.connection.connectedAt)}</span>}
                <button onClick={disconnect} disabled={busy === 'disconnect'} className={`${btn} ml-auto text-rose-600`}>
                  {busy === 'disconnect' ? <Loader2 size={12} className="animate-spin" /> : <Unlink size={12} />} {zh ? '中斷連接' : 'Disconnect'}
                </button>
              </div>
            ) : (
              <button onClick={connect} disabled={busy === 'connect'} className="btn-primary text-sm flex items-center gap-2">
                {busy === 'connect' ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} />} {zh ? '登入 Microsoft，連接我的 OneDrive' : 'Sign in with Microsoft to connect OneDrive'}
              </button>
            )}
          </div>

          {/* 2. One folder per branch */}
          <div className={`glass-card p-6 ${!connected ? 'opacity-50 pointer-events-none' : ''}`}>
            <h2 className="font-bold mb-1">{zh ? '2 · 每間舖嘅單據資料夾' : '2 · Receipts folder per branch'}</h2>
            <p className="text-xs text-ink-soft mb-3">
              {zh
                ? '每間舖揀自己嗰個資料夾（可以喺 OneDrive 唔同位置）。資料夾入面再分年份／月份子資料夾都冇問題，全部會自動讀。設定後只會讀由而家開始新上載嘅檔案，舊單據唔會重複入帳。'
                : 'Pick each branch\'s own folder (they can live anywhere in OneDrive). Year/month sub-folders inside are read automatically. Only files uploaded from now on are read — old receipts are not re-entered.'}
            </p>
            <div className="space-y-2">
              {status.branches.map((b) => {
                const chosen = (cfg?.branchFolders || []).find((f) => f.branchKey === b.key);
                return (
                  <div key={b.key} className="flex items-center gap-3 text-sm flex-wrap">
                    <span className="w-36 shrink-0 font-medium">{zh ? b.zh : b.en}</span>
                    {chosen ? (
                      <span className="inline-flex items-center gap-1.5 flex-1 min-w-[200px] truncate"><FolderOpen size={15} className="text-pink shrink-0" /> <span className="truncate">{chosen.path || chosen.name}</span></span>
                    ) : <span className="text-ink-soft italic flex-1 min-w-[200px]">{zh ? '未揀' : 'Not chosen'}</span>}
                    <button onClick={() => openBrowser('folder', b.key)} disabled={busy === 'folder'} className={btn}><Folder size={12} /> {chosen ? (zh ? '改' : 'Change') : (zh ? '揀資料夾' : 'Choose')}</button>
                    {chosen && <button onClick={() => removeBranchFolder(b.key)} disabled={busy === 'folder'} className={`${btn} text-rose-600`}><X size={12} /></button>}
                  </div>
                );
              })}
            </div>
          </div>

          {browseMode === 'folder' && browserPanel}

          {/* 3. Excel — one Financial Master workbook per branch */}
          <div className={`glass-card p-6 ${!connected ? 'opacity-50 pointer-events-none' : ''}`}>
            <h2 className="font-bold mb-1">{zh ? '3 · 同步到每間舖嘅 Financial Master Excel' : '3 · Mirror into each branch\'s Financial Master'}</h2>
            <p className="text-xs text-ink-soft mb-3">
              {zh
                ? '每間舖揀自己嗰個 Excel 檔就得。唔使揀 sheet：每張單據會按佢嘅月份自動寫入嗰張月份 sheet（例如 NOV-2026），Vendor 欄寫商戶、Amount 欄寫金額、Date 欄（A）寫單據日期、Remarks 欄（U）寫摘要／備註；由固定支出上面第一個空行開始，一張張向上疊。另外會喺嗰行寫一個 SPACO ID 落一個你冇用嘅欄（預設 V 欄），改數或刪除時先搵得返同一行。'
                : 'Pick each branch\'s workbook. No sheet to choose: every receipt goes onto its own month sheet (e.g. NOV-2026) on the first empty line above “Total Expenses” — item under Vendor, amount under Amount, receipt date in the Date column (A), note in Remarks (U). A SPACO ID is written in an unused column (V by default) so edits and deletes find the same line.'}
            </p>
            <div className="space-y-2">
              {status.branches.map((b) => {
                const x = cfg?.excelByBranch?.[b.key];
                const editing = excelPick?.branchKey === b.key;
                const monthMode = x && (x.mode === 'month' || (!x.mode && !x.worksheet));
                return (
                  <div key={b.key}>
                    <div className="flex items-center gap-3 text-sm flex-wrap">
                      <span className="w-36 shrink-0 font-medium">{zh ? b.zh : b.en}</span>
                      {x ? (
                        <span className="flex-1 min-w-[200px] truncate text-xs">
                          <FileSpreadsheet size={14} className="inline text-emerald-600 mr-1" />{x.name}
                          <span className="text-ink-soft">
                            {monthMode
                              ? ` · ${zh ? '按月份 sheet' : 'month sheets'} · Vendor=${x.vendorColumn || 'Q'} Amount=${x.amountColumn || 'R'}${x.dateColumn ? ` ${zh ? '日期' : 'Date'}=${x.dateColumn}` : ''}${x.noteColumn ? ` ${zh ? '備註' : 'Remarks'}=${x.noteColumn}` : ''} ID=${x.idColumn || 'V'}`
                              : ` · sheet「${x.worksheet}」· ID=${x.columns?.id}`}
                          </span>
                        </span>
                      ) : <span className="text-ink-soft italic flex-1 min-w-[200px]">{zh ? '未揀' : 'Not chosen'}</span>}
                      <button onClick={() => openBrowser('excel', b.key)} disabled={busy === 'excel' || busy === 'meta'} className={btn}><FileSpreadsheet size={12} /> {x ? (zh ? '改' : 'Change') : (zh ? '揀 Excel 檔' : 'Choose')}</button>
                      {x && <button onClick={() => clearExcel(b.key)} disabled={busy === 'excel'} className={`${btn} text-rose-600`}><X size={12} /></button>}
                    </div>
                    {editing && excelPick && (
                      <div className="mt-2 ml-0 md:ml-36 border border-charcoal/10 rounded-xl p-4 space-y-3 text-sm bg-white/60">
                        <div className="flex items-center gap-2"><FileSpreadsheet size={15} className="text-emerald-600" /> <span className="font-medium truncate">{excelPick.path}</span>
                          <button onClick={() => { setExcelPick(null); setMeta(null); }} className="ml-auto text-ink-soft hover:text-rose-600"><X size={14} /></button></div>
                        {busy === 'meta' || !meta ? (
                          <p className="text-xs text-ink-soft flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> {zh ? '讀取 sheet…' : 'Reading sheets…'}</p>
                        ) : (
                          <>
                            <p className="text-xs">
                              {monthSheets.length > 0
                                ? (zh ? `搵到 ${monthSheets.length} 張月份 sheet：` : `${monthSheets.length} month sheets found: `) + monthSheets.map((w) => w.name).join('、')
                                : (zh ? '⚠ 呢個檔案未見有月份 sheet（例如 NOV-2026）— 單據會等到嗰個月嘅 sheet 開咗先寫入。' : '⚠ No month sheets (e.g. NOV-2026) yet — rows wait until that month\'s sheet exists.')}
                            </p>
                            <p className="text-xs">
                              {detectedOn.length > 0
                                ? <span className="text-emerald-700 inline-flex items-center gap-1"><Check size={12} /> {zh ? `已自動認出 Vendor / Amount / Date / Remarks 欄（喺 ${detectedOn.slice(0, 3).join('、')}${detectedOn.length > 3 ? '…' : ''}）` : `Vendor / Amount / Date / Remarks columns detected (on ${detectedOn.slice(0, 3).join(', ')}${detectedOn.length > 3 ? '…' : ''})`}</span>
                                : <span className="text-amber-700 inline-flex items-center gap-1"><AlertTriangle size={12} /> {zh ? '未認出「Vendor | Amount」標題，請喺下面填返欄位' : 'Could not find the “Vendor | Amount” header — fill the columns below'}</span>}
                            </p>
                            <div className="flex flex-wrap gap-3">
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? 'Vendor（項目）欄' : 'Vendor column'}</span>
                                <input value={vendorCol} onChange={(e) => setVendorCol(e.target.value.toUpperCase())} className={`mt-1 block w-16 ${inputCls}`} /></label>
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? 'Amount（金額）欄' : 'Amount column'}</span>
                                <input value={amountCol} onChange={(e) => setAmountCol(e.target.value.toUpperCase())} className={`mt-1 block w-16 ${inputCls}`} /></label>
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? '標題行' : 'Header row'}</span>
                                <input type="number" min={1} value={headerRow} onChange={(e) => setHeaderRow(Math.max(1, parseInt(e.target.value) || 1))} className={`mt-1 block w-16 ${inputCls}`} /></label>
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? '日期欄（留空＝唔寫）' : 'Date column (blank = skip)'}</span>
                                <input value={dateCol} onChange={(e) => setDateCol(e.target.value.toUpperCase())} className={`mt-1 block w-16 ${inputCls}`} /></label>
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? '備註欄（留空＝唔寫）' : 'Remarks column (blank = skip)'}</span>
                                <input value={noteCol} onChange={(e) => setNoteCol(e.target.value.toUpperCase())} className={`mt-1 block w-16 ${inputCls}`} /></label>
                              <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? 'SPACO ID 寫入邊欄（空欄）' : 'SPACO ID column (unused)'}</span>
                                <input value={idCol} onChange={(e) => setIdCol(e.target.value.toUpperCase())} className={`mt-1 block w-16 ${inputCls}`} /></label>
                            </div>
                            <p className="text-xs text-ink-soft">{zh ? '每張月份 sheet 都會再自動對一次標題；上面嘅欄位只係認唔出時先用。' : 'Each month sheet is re-checked for the header; the letters above are only the fallback.'}</p>
                            <button onClick={saveExcel} disabled={busy === 'excel'} className="btn-primary text-xs flex items-center gap-1">
                              {busy === 'excel' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} {zh ? '儲存呢間舖嘅 Excel 設定' : 'Save this branch\'s Excel settings'}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {browseMode === 'excel' && browserPanel}

          {/* 3b. Excel 支出 → 網站 (2026-12-06) */}
          <div className={`glass-card p-6 ${!connected ? 'opacity-50 pointer-events-none' : ''}`}>
            <h2 className="font-bold mb-1">{zh ? '3b · Excel 手打支出 → 網站' : '3b · Typed-in Excel expenses → site'}</h2>
            <p className="text-xs text-ink-soft mb-3">
              {zh
                ? '每 15 分鐘讀每間舖本月同上月 sheet 嘅 Expenses 區：冇 SPACO ID 嘅手打行會入支出管理（來源「Excel」），並喺 V 欄寫上 SPACO ID；之後你喺 Excel 改金額／日期／備註或者刪行，網站跟住改。同網站已有嘅同名同金額行（例如租金）會對上而唔會重複。單據行同網站入嘅行如果喺 Excel 唔見咗，只會提示，唔會刪。'
                : 'Every 15 min the Expenses block of each branch\'s current and previous month sheet is read: hand-typed lines without a SPACO ID become expenses (source “Excel”) and get an ID in column V; later edits or deletions in Excel follow. A line matching an existing site row (rent …) is linked, not duplicated. Receipt / site rows missing in Excel are reported, never deleted.'}
            </p>
            <div className="flex gap-2 flex-wrap">
              <button onClick={() => importExcel(true)} disabled={busy !== null || !Object.keys(cfg?.excelByBranch || {}).length} className={btn}>
                {busy === 'import-preview' ? <Loader2 size={12} className="animate-spin" /> : <FileSpreadsheet size={12} />} {zh ? '預覽（唔會改嘢）' : 'Preview (no changes)'}
              </button>
              <button onClick={() => importExcel(false)} disabled={busy !== null || !Object.keys(cfg?.excelByBranch || {}).length} className={btn}>
                {busy === 'import' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} {zh ? '立即讀入' : 'Import now'}
              </button>
            </div>
            {importResult && <pre className="text-xs mt-3 whitespace-pre-wrap font-sans">{importResult.dryRun ? (zh ? '預覽：\n' : 'Preview:\n') : ''}{importResult.text}</pre>}
          </div>

          {/* 4. Booking mirror (2026-11-28) */}
          <div className={`glass-card p-6 ${!connected ? 'opacity-50 pointer-events-none' : ''}`}>
            <h2 className="font-bold mb-1">{zh ? '4 · 將所有 booking 同付款鏡像入 Financial Master' : '4 · Mirror every booking and payment into the Financial Master'}</h2>
            <p className="text-xs text-ink-soft mb-3">
              {zh
                ? `網站係正本，Excel 係鏡。由你揀嘅第一個月起，每張月份 sheet 嘅 Booking Details（日期、時間、人數、Rent／BBQ／Shisha／到會／Drinks／優惠／手續費／加時）、Transaction（每筆付款一行，P 用 =SUM）、Source、Returned Deposit，同每個 booking 嘅 Kpay 手續費／佣金（Vendor／Amount）都由網站填寫同更新，每 15 分鐘一次。手打嘅 booking 行如果同網站同一日、同一開始時間，會被接管並寫入 SPACO ID；對唔上嘅手打行唔會郁，會列出嚟。單據行、固定支出、Total 同分帳公式唔會碰。${status.env !== 'production' ? `而家係測試環境（${status.env}）：喺呢度揀嘅檔只會由測試站寫，請揀一份 COPY。` : '呢度揀嘅檔會由正式站寫。'}`
                : `The site is the source of truth; Excel mirrors it. From the first month you pick, each month sheet's Booking Details, Transaction lines (one per payment, P as =SUM), Source, Returned Deposit and the per-booking Kpay fee / commission (Vendor/Amount) are written and refreshed by the site every 15 min. A hand-typed booking line with the same date and start time is taken over (SPACO ID written); other hand-typed lines are left alone and listed. Receipt lines, fixed costs, totals and the profit-split formulas are not touched. ${status.env !== 'production' ? `This is the ${status.env} environment: a workbook chosen here is written only by the test site — pick a COPY.` : 'A workbook chosen here is written by the production site.'}`}
            </p>
            <div className="space-y-2">
              {status.branches.map((b) => {
                const t = cfg?.bookingMirror?.[b.key];
                const st = status.mirror?.[b.key];
                const editing = mirrorPick?.branchKey === b.key;
                const otherEnv = t && t.env !== status.env;
                return (
                  <div key={b.key}>
                    <div className="flex items-center gap-3 text-sm flex-wrap">
                      <span className="w-36 shrink-0 font-medium">{zh ? b.zh : b.en}</span>
                      {t ? (
                        <span className="flex-1 min-w-[200px] truncate text-xs">
                          <FileSpreadsheet size={14} className="inline text-emerald-600 mr-1" /><span title={t.path}>{t.path || t.name}</span>
                          <span className="text-ink-soft"> · {zh ? '由' : 'from'} {t.fromMonth}{otherEnv ? (zh ? ` · 只由 ${t.env} 環境寫` : ` · written by ${t.env} only`) : ''}</span>
                          {st?.lastRunAt && <span className="text-ink-soft"> · {zh ? '上次' : 'last'} {fmtTime(st.lastRunAt)}</span>}
                          {st?.lastError && <span className="text-rose-600"> · {st.lastError}</span>}
                        </span>
                      ) : <span className="text-ink-soft italic flex-1 min-w-[200px]">{zh ? '未揀' : 'Not chosen'}</span>}
                      <button onClick={() => openBrowser('mirror', b.key)} disabled={!!busy} className={btn}><FileSpreadsheet size={12} /> {t ? (zh ? '改' : 'Change') : (zh ? '揀 Excel 檔' : 'Choose')}</button>
                      {t && !otherEnv && <button onClick={() => previewMirror(b.key)} disabled={!!busy} className={btn}>{busy === `mirror-preview-${b.key}` ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} {zh ? '預覽' : 'Preview'}</button>}
                      {t && !otherEnv && <button onClick={() => runMirror(b.key)} disabled={!!busy} className={`${btn} border-pink/40`}>{busy === `mirror-run-${b.key}` ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} {zh ? '立即鏡像' : 'Mirror now'}</button>}
                      {t && <button onClick={() => clearMirror(b.key)} disabled={!!busy} className={`${btn} text-rose-600`}><X size={12} /></button>}
                    </div>
                    {editing && mirrorPick && (
                      <div className="mt-2 ml-0 md:ml-36 border border-charcoal/10 rounded-xl p-4 space-y-3 text-sm bg-white/60">
                        <div className="flex items-center gap-2"><FileSpreadsheet size={15} className="text-emerald-600" /> <span className="font-medium truncate">{mirrorPick.path}</span>
                          <button onClick={() => setMirrorPick(null)} className="ml-auto text-ink-soft hover:text-rose-600"><X size={14} /></button></div>
                        <label className="block"><span className="text-xs font-semibold text-ink-soft">{zh ? '由邊個月開始鏡像（之前嘅月份唔會碰）' : 'First month to mirror (earlier months are left alone)'}</span>
                          <input type="month" value={mirrorFrom} onChange={(e) => setMirrorFrom(e.target.value)} className={`mt-1 block ${inputCls}`} /></label>
                        <p className="text-xs text-amber-700 flex items-start gap-1"><AlertTriangle size={12} className="mt-0.5 shrink-0" /> {zh ? '由呢個月起，booking 行以網站為準：手打嘅同日同時間 booking 會被接管改寫。第一次請先按「預覽」。' : 'From this month on, booking lines follow the site: a hand-typed booking on the same date and start time is taken over. Run Preview first.'}</p>
                        <button onClick={saveMirror} disabled={busy === 'mirror'} className="btn-primary text-xs flex items-center gap-1">
                          {busy === 'mirror' ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />} {zh ? '儲存' : 'Save'}
                        </button>
                      </div>
                    )}
                    {t && st && Object.keys(st.months || {}).length > 0 && !editing && (
                      <ul className="ml-0 md:ml-36 mt-1 text-[11px] text-ink-soft space-y-0.5">
                        {Object.entries(st.months).sort(([a], [c]) => a.localeCompare(c)).map(([m, ms]) => (
                          <li key={m} className={ms.error ? 'text-rose-600' : ''}>{describeMonth({ month: m, ...ms }, false)}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
            {mirrorResult && <pre className="text-xs mt-3 whitespace-pre-wrap font-sans bg-cream/60 rounded-lg p-3">{mirrorResult}</pre>}
          </div>

          {browseMode === 'mirror' && browserPanel}

          {/* 4. Sync + log */}
          <div className={`glass-card p-6 ${!connected ? 'opacity-50 pointer-events-none' : ''}`}>
            <div className="flex items-center gap-3 flex-wrap mb-3">
              <h2 className="font-bold">{zh ? '5 · 單據同步狀態' : '5 · Receipt sync'}</h2>
              <span className="text-xs text-ink-soft">{zh ? '上次掃描：' : 'Last scan: '}{fmtTime(cfg?.lastScanAt)}</span>
              {cfg?.lastScanError && <span className="text-xs text-rose-600 inline-flex items-center gap-1"><AlertTriangle size={12} /> {cfg.lastScanError}</span>}
              <button
                onClick={togglePause}
                disabled={busy !== null}
                className={`ml-auto px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 ${paused ? 'bg-rose-100 text-rose-700 hover:bg-rose-200' : 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'}`}
                title={paused
                  ? (zh ? `已暫停（${fmtTime(cfg?.receiptsPausedAt)}）— 撳一下開返` : `Paused since ${fmtTime(cfg?.receiptsPausedAt)} — click to resume`)
                  : (zh ? '自動入帳運作中 — 撳一下暫停' : 'Auto-ingest running — click to pause')}
              >
                {busy === 'pause' ? <Loader2 size={14} className="animate-spin" /> : paused ? <ToggleLeft size={14} /> : <ToggleRight size={14} />}
                {paused ? (zh ? '已暫停' : 'Paused') : (zh ? '運作中' : 'On')}
              </button>
              <button onClick={rewriteExcel} disabled={busy === 'rewrite' || busy === 'sync' || !Object.keys(cfg?.excelByBranch || {}).length} className={btn} title={zh ? '將所有單據行按而家嘅規則重新放入 Excel' : 'Re-place every receipt line in Excel under the current rule'}>
                {busy === 'rewrite' ? <Loader2 size={12} className="animate-spin" /> : <FileSpreadsheet size={12} />} {zh ? '重寫 Excel 單據行' : 'Rewrite Excel lines'}
              </button>
              <button onClick={syncNow} disabled={paused || busy === 'sync' || busy === 'rewrite' || !(cfg?.branchFolders || []).length} className={btn} title={paused ? (zh ? '已暫停 — 開返個掣先可以同步' : 'Paused — switch it back on to sync') : undefined}>
                {busy === 'sync' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} {zh ? '立即同步' : 'Sync now'}
              </button>
            </div>
            {paused && (
              <p className="text-xs text-rose-700 bg-rose-50 rounded-lg px-3 py-2 mb-3 inline-flex items-center gap-1.5">
                <AlertTriangle size={12} />
                {zh
                  ? `單據同步已暫停（${fmtTime(cfg?.receiptsPausedAt)} 起）。期間上載嘅單據唔會自動入帳；開返個掣之後會一併補讀。`
                  : `Receipt sync paused since ${fmtTime(cfg?.receiptsPausedAt)}. Files uploaded meanwhile are not read until you switch it back on.`}
              </p>
            )}
            {syncResult && <p className="text-sm mb-3">{syncResult}</p>}
            {status.recent.length === 0 ? (
              <p className="text-xs text-ink-soft italic">{zh ? '仲未讀過任何檔案。上載一張單據到分店資料夾試試。' : 'No files read yet — upload a receipt into a branch folder to try it.'}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr className="text-ink-soft text-left">
                    <th className="py-1 pr-2">{zh ? '檔案' : 'File'}</th><th className="pr-2">{zh ? '資料夾' : 'Folder'}</th><th className="pr-2">{zh ? '分店' : 'Branch'}</th><th className="pr-2">{zh ? '狀態' : 'Status'}</th><th className="pr-2">{zh ? '時間' : 'When'}</th><th></th>
                  </tr></thead>
                  <tbody>
                    {status.recent.map((f) => {
                      const s = statusLabel[f.status] || { zh: f.status, en: f.status, cls: 'bg-gray-100' };
                      return (
                        <tr key={f.id} className="border-t border-charcoal/5">
                          <td className="py-1.5 pr-2 max-w-[220px] truncate">{f.webUrl ? <a href={f.webUrl} target="_blank" rel="noreferrer" className="hover:text-pink inline-flex items-center gap-1">{f.name} <ExternalLink size={10} /></a> : f.name}{f.fileDeleted && <span className="ml-1 text-rose-500">({zh ? '已刪' : 'deleted'})</span>}</td>
                          <td className="pr-2 text-ink-soft max-w-[160px] truncate">{f.folderPath?.replace(/\/[^/]*$/, '')}</td>
                          <td className="pr-2">{status.branches.find((b) => b.key === f.branchKey)?.[zh ? 'zh' : 'en'] || f.branchKey || '—'}</td>
                          <td className="pr-2"><span className={`px-1.5 py-0.5 rounded ${s.cls}`}>{zh ? s.zh : s.en}</span>{f.error && <span className="ml-1 text-rose-600" title={f.error}>{f.error.slice(0, 60)}</span>}</td>
                          <td className="pr-2 text-ink-soft whitespace-nowrap">{fmtTime(f.processedAt || f.queuedAt)}</td>
                          <td>{f.expenseId && <a href={`/${locale}/admin/expenses`} className="text-pink hover:underline">{zh ? '支出管理' : 'Expenses'}</a>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
