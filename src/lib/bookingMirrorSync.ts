// Booking mirror (2026-11-28) — server side: load the bookings of each
// mirrored branch, plan each month sheet with `planBookingMirror`, apply
// the plan through Graph, remember the outcome in
// `system/onedrive_booking_mirror`. Pure planning lives in bookingMirror.ts.
//
// Runs only for targets chosen on THIS Vercel environment: preview and
// production share Firestore, so the test site mirrors into the copy
// workbook Heidi picked there while production leaves it alone.

import 'server-only';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin';
import {
  getReceiptsConfig, listWorksheetNames, getUsedRange, insertCellsDown, clearRange, writeRangeFormulas,
  unmergeRange, graphBatch, rangeActionUrl, openWorkbookSession, closeWorkbookSession,
} from './msgraph';
import { findMonthSheet, parseRangeAddress } from './receiptExtract';
import {
  detectBookingLayout, planBookingMirror, toMirrorBooking, type MirrorBooking, type MirrorOp, type MirrorPlan,
} from './bookingMirror';
import { monthCloseSales, countsForFinance, branchKey as branchKeyOf } from './finance';
import { bookingTransactions } from './salesRecord';
import { commissionForBooking, adminDiscountAmount } from './bookingMoney';
import { reconcileKpayFees, kpayFeeOf } from './kpayReconcile';
import { channelIdLabel, sanitizeChannelRegistry, defaultChannelRegistry, type ChannelDef } from './marketingChannels';
import { loadAllVenuesServer } from './venueRegistryServer';
import { loadAddOnConfigServer } from './addOnConfigServer';
import type { BookingRecord, CommissionRule, OneDriveBookingMirrorTarget, BookingMirrorState, BookingMirrorMonthState } from '@/types';
import type { StoredKpayStatement } from './kpayStatement';

export const MIRROR_STATE_DOC = 'system/onedrive_booking_mirror';

/** The environment this process may mirror for. */
export function mirrorEnv(): string {
  return process.env.VERCEL_ENV || 'development';
}

function hkMonth(d = new Date()): string {
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 7);
}
function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

// ── Data ───────────────────────────────────────────────────────────────

interface FinanceCfg { commissionRules: Record<string, CommissionRule>; kpayFeePct: number }

/** `system/finance_config` through the Admin SDK (expenses.ts reads it
 *  with the client SDK; same defaults as DEFAULT_FINANCE_CONFIG there). */
async function loadFinanceConfig(): Promise<FinanceCfg> {
  const defaults: FinanceCfg = {
    commissionRules: { agent: { pct: 10, base: 'rent' }, reubird: { pct: 10, base: 'total' }, commonroom: { pct: 10, base: 'total' } },
    kpayFeePct: 1.5,
  };
  try {
    const snap = await adminDb.doc('system/finance_config').get();
    if (!snap.exists) return defaults;
    const d = snap.data() as Partial<FinanceCfg>;
    return {
      commissionRules: d.commissionRules && Object.keys(d.commissionRules).length > 0 ? d.commissionRules : defaults.commissionRules,
      kpayFeePct: typeof d.kpayFeePct === 'number' ? d.kpayFeePct : defaults.kpayFeePct,
    };
  } catch { return defaults; }
}

async function loadKpayStatements(): Promise<StoredKpayStatement[]> {
  try {
    const snap = await adminDb.collection('month_closes').where('branchKey', '==', 'kpay-statement').get();
    return snap.docs.map((d) => d.data() as StoredKpayStatement).filter((s) => typeof s.month === 'string' && Array.isArray(s.transactions));
  } catch { return []; }
}

// Falls back to the built-in registry (行家, Reubird, …) — a bare `null`
// made channelIdLabel print the raw id, so her Source column read
// 'agent' instead of 行家.
async function loadChannelRegistry(): Promise<ChannelDef[]> {
  try {
    const snap = await adminDb.doc('site_content/channels').get();
    return (snap.exists ? sanitizeChannelRegistry(snap.data()?.items) : null) || defaultChannelRegistry();
  } catch { return defaultChannelRegistry(); }
}

/** Bookings of one branch between two dates that count for the books. */
async function loadBranchBookings(branchKey: string, fromDate: string, toDate: string): Promise<BookingRecord[]> {
  const venues = await loadAllVenuesServer().catch(() => []);
  const includeTest = mirrorEnv() !== 'production';
  const snap = await adminDb.collection('bookings').where('date', '>=', fromDate).where('date', '<=', toDate).get();
  const out: BookingRecord[] = [];
  for (const d of snap.docs) {
    const b = { id: d.id, ...d.data() } as BookingRecord;
    if (branchKeyOf(b.venueId, venues) !== branchKey) continue;
    if (!countsForFinance(b, { includeTest })) continue;
    out.push(b);
  }
  return out;
}

interface Derivers { toMirror: (b: BookingRecord) => MirrorBooking }

async function buildDerivers(bookings: BookingRecord[]): Promise<Derivers> {
  await loadAddOnConfigServer().catch(() => undefined); // custom add-on categories for salesCategoryBreakdown
  const [cfg, statements, registry] = await Promise.all([loadFinanceConfig(), loadKpayStatements(), loadChannelRegistry()]);
  const recon = reconcileKpayFees(bookings, statements, cfg.kpayFeePct);
  const ctx = {
    channelLabel: (id: string | null | undefined, fallback?: string | null) => (id ? channelIdLabel(id, 'zh', registry) || fallback || id : ''),
    commissionRule: (id: string | null | undefined) => (id ? cfg.commissionRules[id] : undefined),
    kpayFee: (bookingId: string) => { const f = kpayFeeOf(recon, bookingId); return { fee: f.fee, allActual: f.lines.every((l) => l.actual) }; },
  };
  return {
    toMirror: (b) => toMirrorBooking(b, {
      // The same maths as the 月結 page row (monthCloseSales): whatever the
      // five columns do not explain (自訂項目 without a column, 補差額…)
      // rides in 加時/罰款, so Excel and 月結 can never disagree.
      cats: (() => { const c = monthCloseSales(b); return { rent: c.rent, bbq: c.bbqHotpot, shisha: c.shisha, cater: c.cater, drinks: c.drinks, extPenalty: c.extPenalty }; })(),
      pointsPromo: monthCloseSales(b).pointsPromo,
      txs: bookingTransactions(b),
      commission: commissionForBooking(b, ctx.commissionRule(b.marketingChannel)),
      adminDiscount: adminDiscountAmount(b),
    }, ctx),
  };
}

// ── Applying a plan ────────────────────────────────────────────────────

const RANGE_RE = /^[A-Z]+\d+(?::[A-Z]+\d+)?$/;

/** Run the ops in order; merges are packed into $batch calls. Returns the
 *  number of ops applied; stops (without throwing) at the deadline. */
const MERGE_BATCH = 8;

async function applyOps(itemId: string, sheet: string, ops: MirrorOp[], deadlineAt: number): Promise<{ applied: number; partial: boolean }> {
  let applied = 0;
  let i = 0;
  const t0 = Date.now();
  const log = (what: string) => console.log(`[booking-mirror] ${sheet} +${Date.now() - t0}ms ${what}`);
  while (i < ops.length) {
    if (Date.now() > deadlineAt) { log(`deadline after ${applied}/${ops.length} ops`); return { applied, partial: true }; }
    const op = ops[i];
    if (op.op === 'merge') {
      // A few merges per $batch so the deadline is honoured between batches.
      const batch: Array<{ method: 'POST'; url: string; body?: unknown }> = [];
      while (i < ops.length && ops[i].op === 'merge' && batch.length < MERGE_BATCH) {
        const m = ops[i] as Extract<MirrorOp, { op: 'merge' }>;
        batch.push({ method: 'POST', url: rangeActionUrl(itemId, sheet, m.range, 'merge'), body: { across: false } });
        i++;
      }
      await graphBatch(batch);
      applied += batch.length;
      log(`merged ${batch.length} ranges`);
      continue;
    }
    log(`${op.op} ${'range' in op ? op.range : 'address' in op ? op.address : `at ${op.at} ×${op.count}`}`);
    if (op.op === 'insertRows') {
      await insertCellsDown(itemId, sheet, `A${op.at}:${lastColumnOf(ops)}${op.at + op.count - 1}`);
    } else if (op.op === 'unmerge') {
      if (!RANGE_RE.test(op.range)) throw new Error(`bad range ${op.range}`);
      await unmergeRange(itemId, sheet, op.range);
    } else if (op.op === 'clear') {
      await clearRange(itemId, sheet, op.range);
    } else if (op.op === 'write') {
      await writeRangeFormulas(itemId, sheet, op.address, op.formulas);
    }
    applied++;
    i++;
  }
  return { applied, partial: false };
}

/** Rightmost column any write touches — the width an insert must cover. */
function lastColumnOf(ops: MirrorOp[]): string {
  let best = 'V';
  for (const op of ops) {
    const addr = op.op === 'write' ? op.address : op.op === 'unmerge' || op.op === 'clear' || op.op === 'merge' ? op.range : '';
    const m = /:([A-Z]+)\d+$/.exec(addr) || /^([A-Z]+)\d+$/.exec(addr);
    if (m && (m[1].length > best.length || (m[1].length === best.length && m[1] > best))) best = m[1];
  }
  return best;
}

// ── One month sheet ────────────────────────────────────────────────────

export interface MonthMirrorResult extends BookingMirrorMonthState { month: string; applied: number; ops: number }

async function planMonth(
  target: OneDriveBookingMirrorTarget, month: string, bookings: MirrorBooking[], sheetNames: string[],
): Promise<{ sheet: string; plan: MirrorPlan } | { error: string }> {
  const sheet = findMonthSheet(sheetNames, month);
  if (!sheet) return { error: `Excel 入面未有 ${month} 嘅月份 sheet — 開咗之後會自動補寫` };
  const used = await getUsedRange(target.itemId, sheet);
  const origin = parseRangeAddress(used.address);
  const layout = detectBookingLayout(used.values, origin, target.idColumn || 'V');
  if (!layout) return { error: `「${sheet}」sheet 認唔出 Date / Time / ppl … Vendor / Amount 標題` };
  const plan = planBookingMirror({ values: used.values, formulas: used.formulas, origin, layout, bookings });
  if (plan.error) return { error: plan.error };
  return { sheet, plan };
}

/** Months a target covers: from its first month to the latest booking
 *  month we know of, never more than 3 months ahead of today. */
function monthsFor(target: OneDriveBookingMirrorTarget, bookings: BookingRecord[]): string[] {
  const now = hkMonth();
  let last = now;
  for (const b of bookings) { const m = b.date.slice(0, 7); if (m > last) last = m; }
  const cap = addMonths(now, 3);
  if (last > cap) last = cap;
  const out: string[] = [];
  for (let m = target.fromMonth; m <= last && out.length < 12; m = addMonths(m, 1)) out.push(m);
  return out;
}

export interface BranchMirrorResult { branchKey: string; months: MonthMirrorResult[]; error?: string; skipped?: string; path?: string }
export interface MirrorRunSummary { env: string; branches: BranchMirrorResult[]; partial: boolean; skipped?: string }

/** Dry run: what the mirror WOULD do for one branch (every month, or one). */
export async function previewBookingMirror(branchKey: string, month?: string): Promise<BranchMirrorResult> {
  const cfg = await getReceiptsConfig();
  const target = cfg.bookingMirror?.[branchKey];
  if (!target) return { branchKey, months: [], skipped: 'no workbook chosen' };
  const toDate = lastDay(addMonths(hkMonth(), 3));
  const raw = await loadBranchBookings(branchKey, `${target.fromMonth}-01`, toDate);
  const derive = await buildDerivers(raw);
  await openWorkbookSession(target.itemId).catch(() => undefined);
  try {
    const names = await listWorksheetNames(target.itemId);
    const months = month ? [month] : monthsFor(target, raw);
    const out: MonthMirrorResult[] = [];
    for (const m of months) {
      const mine = raw.filter((b) => b.date.slice(0, 7) === m).map(derive.toMirror);
      const p = await planMonth(target, m, mine, names);
      if ('error' in p) { out.push({ month: m, bookings: mine.length, changed: 0, insertedRows: 0, unmatchedHand: [], error: p.error, applied: 0, ops: 0 }); continue; }
      out.push({
        month: m, sheet: p.sheet, bookings: mine.length, changed: p.plan.placed.filter((x) => x.changed).length,
        insertedRows: p.plan.insertedRows, unmatchedHand: p.plan.unmatchedHand, applied: 0, ops: p.plan.ops.length,
      });
    }
    return { branchKey, months: out, path: target.path };
  } finally { await closeWorkbookSession(target.itemId); }
}

/** The real run (cron and 「立即鏡像」): every target of this environment. */
export async function runBookingMirror(opts: { budgetMs?: number; branchKey?: string; month?: string } = {}): Promise<MirrorRunSummary> {
  const deadlineAt = Date.now() + (opts.budgetMs ?? 40_000);
  const env = mirrorEnv();
  const cfg = await getReceiptsConfig();
  const targets = Object.entries(cfg.bookingMirror || {}).filter(([k, t]) => t && t.env === env && (!opts.branchKey || k === opts.branchKey));
  if (targets.length === 0) return { env, branches: [], partial: false, skipped: `no booking-mirror workbook chosen for ${env}` };
  // Longest-waiting branch first. The budget is shared by every branch, so
  // a fixed order let the first branches eat it all and the last one never
  // got written (CWB, 2026-12-04).
  const state = await getMirrorState().catch(() => ({} as BookingMirrorState));
  const ranAt = (k: string): number => {
    const v = state.branches?.[k]?.lastRunAt as { toMillis?: () => number } | undefined;
    return typeof v?.toMillis === 'function' ? v.toMillis() : 0;
  };
  targets.sort((a, b) => ranAt(a[0]) - ranAt(b[0]));
  const summary: MirrorRunSummary = { env, branches: [], partial: false };
  for (const [branchKey, target] of targets) {
    const result: BranchMirrorResult = { branchKey, months: [], path: target.path };
    summary.branches.push(result);
    const statePatch: Array<[string[], unknown]> = [];
    try {
      const toDate = lastDay(addMonths(hkMonth(), 3));
      const raw = await loadBranchBookings(branchKey, `${target.fromMonth}-01`, toDate);
      const derive = await buildDerivers(raw);
      await openWorkbookSession(target.itemId).catch((e) => console.warn('[booking-mirror] no workbook session:', e instanceof Error ? e.message : e));
      const names = await listWorksheetNames(target.itemId);
      const months = opts.month ? [opts.month] : monthsFor(target, raw);
      for (const m of months) {
        if (Date.now() > deadlineAt) { summary.partial = true; break; }
        const mine = raw.filter((b) => b.date.slice(0, 7) === m).map(derive.toMirror);
        const p = await planMonth(target, m, mine, names);
        let r: MonthMirrorResult;
        if ('error' in p) {
          r = { month: m, bookings: mine.length, changed: 0, insertedRows: 0, unmatchedHand: [], error: p.error, applied: 0, ops: 0 };
        } else {
          let applied = 0; let partial = false; let error: string | undefined;
          if (p.plan.ops.length > 0) {
            try { ({ applied, partial } = await applyOps(target.itemId, p.sheet, p.plan.ops, deadlineAt)); }
            catch (e) { error = (e instanceof Error ? e.message : String(e)).slice(0, 400); }
          }
          if (partial) summary.partial = true;
          r = {
            month: m, sheet: p.sheet, bookings: mine.length, changed: p.plan.placed.filter((x) => x.changed).length,
            insertedRows: p.plan.insertedRows, unmatchedHand: p.plan.unmatchedHand, applied, ops: p.plan.ops.length,
            ...(partial ? { partial: true } : {}), ...(error ? { error } : {}),
          };
        }
        result.months.push(r);
        const stored: BookingMirrorMonthState = {
          sheet: r.sheet, bookings: r.bookings, changed: r.changed, insertedRows: r.insertedRows, unmatchedHand: r.unmatchedHand,
          ...(r.error ? { error: r.error } : {}), ...(r.partial ? { partial: true } : {}), at: FieldValue.serverTimestamp(),
        };
        if (!stored.sheet) delete stored.sheet;
        statePatch.push([['branches', branchKey, 'months', m], stored]);
      }
      // A branch the deadline cut off before its first month did not run:
      // leave lastRunAt alone so it goes first next time.
      if (result.months.length > 0) statePatch.push([['branches', branchKey, 'lastRunAt'], FieldValue.serverTimestamp()]);
      statePatch.push([['branches', branchKey, 'lastError'], result.months.find((x) => x.error)?.error || '']);
    } catch (e) {
      result.error = (e instanceof Error ? e.message : String(e)).slice(0, 400);
      statePatch.push([['branches', branchKey, 'lastRunAt'], FieldValue.serverTimestamp()]);
      statePatch.push([['branches', branchKey, 'lastError'], result.error]);
    }
    await closeWorkbookSession(target.itemId);
    await saveMirrorState(statePatch).catch(() => {});
  }
  return summary;
}

/** Field paths as arrays — month keys like 「2026-11」 are not valid in a
 *  dotted string path. */
async function saveMirrorState(patch: Array<[string[], unknown]>): Promise<void> {
  if (patch.length === 0) return;
  const ref = adminDb.doc(MIRROR_STATE_DOC);
  const snap = await ref.get();
  if (!snap.exists) await ref.set({ branches: {} });
  const [first, ...rest] = patch;
  const more: unknown[] = [];
  for (const [path, value] of rest) more.push(new FieldPath(...path), value);
  more.push(new FieldPath('updatedAt'), FieldValue.serverTimestamp());
  await ref.update(new FieldPath(...first[0]), first[1], ...more);
}

export async function getMirrorState(): Promise<BookingMirrorState> {
  const snap = await adminDb.doc(MIRROR_STATE_DOC).get();
  return (snap.exists ? snap.data() : {}) as BookingMirrorState;
}
