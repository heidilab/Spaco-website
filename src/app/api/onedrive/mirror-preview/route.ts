import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { previewBookingMirror } from '@/lib/bookingMirrorSync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// GET /api/onedrive/mirror-preview?branchKey=cwb[&month=2026-11] — dry run:
// what the mirror would write, nothing touched.
export async function GET(req: NextRequest) {
  const gate = await requireAdmin(req, 'staff');
  if (!gate.ok) return gate.res;
  const branchKey = req.nextUrl.searchParams.get('branchKey');
  const month = req.nextUrl.searchParams.get('month') || undefined;
  if (!branchKey) return NextResponse.json({ error: 'branchKey required' }, { status: 400 });
  try {
    return NextResponse.json(await previewBookingMirror(branchKey, month && /^\d{4}-\d{2}$/.test(month) ? month : undefined));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'preview failed' }, { status: 502 });
  }
}
