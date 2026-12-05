import { NextRequest, NextResponse } from 'next/server';
import { runExcelExpenseImport } from '@/lib/excelExpenseImportServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Excel 支出 → 網站 — every 15 min (offset from the receipts and booking
 * mirror crons): lines Heidi typed in her month sheets become expenses,
 * her edits and deletions follow. Nothing until a Financial Master is
 * chosen per branch in 後台.
 */
export async function GET(request: NextRequest) {
  const auth = request.headers.get('authorization');
  if (process.env.CRON_SECRET && auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const summary = await runExcelExpenseImport({ budgetMs: 42_000 });
  return NextResponse.json({ ok: !summary.sheets.some((s) => s.error), ...summary });
}
