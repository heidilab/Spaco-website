import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { runExcelExpenseImport } from '@/lib/excelExpenseImportServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST /api/onedrive/excel-import { dryRun?: boolean } — read the hand-typed
// Expenses lines of every branch's current + previous month sheet into
// 支出管理 (source 'excel'); dryRun only lists what would change.
export async function POST(req: Request) {
  const gate = await requireAdmin(req, 'staff');
  if (!gate.ok) return gate.res;
  const body = await req.json().catch(() => ({})) as { dryRun?: boolean };
  try {
    return NextResponse.json(await runExcelExpenseImport({ dryRun: body.dryRun === true, budgetMs: 38_000 }));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'import failed' }, { status: 502 });
  }
}
