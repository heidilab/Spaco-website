import { NextRequest, NextResponse } from 'next/server';
import { runBookingMirror } from '@/lib/bookingMirrorSync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Booking mirror — every 15 min (offset from the receipts cron so the two
 * never write the same workbook at once): every booking + payment of each
 * mirrored branch → its Financial Master month sheets. Does nothing until
 * a workbook is chosen for this environment in 後台 → OneDrive 連結.
 */
export async function GET(request: NextRequest) {
  const auth = request.headers.get('authorization');
  if (process.env.CRON_SECRET && auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const summary = await runBookingMirror({ budgetMs: 42_000 });
  return NextResponse.json({ ok: !summary.branches.some((b) => b.error), ...summary });
}
