import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { runBookingMirror } from '@/lib/bookingMirrorSync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST /api/onedrive/mirror-run — 「立即鏡像」: same run as the cron, for
// one branch / month when the body names them. Relay while `partial`.
export async function POST(req: Request) {
  const gate = await requireAdmin(req, 'staff');
  if (!gate.ok) return gate.res;
  let body: { branchKey?: string; month?: string } = {};
  try { body = await req.json(); } catch { /* no body = everything */ }
  try {
    return NextResponse.json(await runBookingMirror({
      budgetMs: 38_000,
      ...(typeof body.branchKey === 'string' ? { branchKey: body.branchKey } : {}),
      ...(typeof body.month === 'string' && /^\d{4}-\d{2}$/.test(body.month) ? { month: body.month } : {}),
    }));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'mirror failed' }, { status: 502 });
  }
}
