import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { loadAllVenuesServer } from '@/lib/venueRegistryServer';
import { conflictIdsFor } from '@/lib/venueConflicts';
import { buildBusyIntervals, daysBetween, isIsoDate, MAX_RANGE_DAYS, type BusyRow } from '@/lib/csHubAvailability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/cs-hub/availability/<venueId>?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Authorization: Bearer <CS_HUB_SECRET>
 *
 * Read-only feed for Heidi's CS Hub (2026-12-06): the busy intervals of
 * one venue — its own blocked_slots plus those of the venues that share
 * its space — in Hong Kong time. Test bookings are left out on
 * production. No customer data leaves: only times.
 */
export async function GET(req: NextRequest, { params }: { params: { venue: string } }) {
  const secret = process.env.CS_HUB_SECRET;
  const auth = req.headers.get('authorization') || '';
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const venue = params.venue;
  const from = req.nextUrl.searchParams.get('from');
  const to = req.nextUrl.searchParams.get('to');
  if (!isIsoDate(from) || !isIsoDate(to) || daysBetween(from, to) < 0) {
    return NextResponse.json({ error: 'from and to must be YYYY-MM-DD with from <= to' }, { status: 400 });
  }
  if (daysBetween(from, to) > MAX_RANGE_DAYS) {
    return NextResponse.json({ error: `range too long (max ${MAX_RANGE_DAYS} days)` }, { status: 400 });
  }

  const venues = await loadAllVenuesServer();
  const me = venues.find((v) => v.id === venue || v.slug === venue);
  if (!me) {
    return NextResponse.json({
      error: 'unknown venue',
      venues: venues.filter((v) => v.active !== false).map((v) => ({ id: v.id, name: v.name })),
    }, { status: 404 });
  }
  const ids = new Set(conflictIdsFor(me.id, venues));
  const isProd = process.env.VERCEL_ENV === 'production';

  const snap = await adminDb.collection('blocked_slots')
    .where('date', '>=', from)
    .where('date', '<=', to)
    .get();
  const rows: BusyRow[] = [];
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as { venueId?: string; date?: string; startTime?: string; endTime?: string; isTest?: boolean };
    if (!s.venueId || !ids.has(s.venueId)) return;
    if (isProd && s.isTest) return;
    if (typeof s.date !== 'string' || typeof s.startTime !== 'string' || typeof s.endTime !== 'string') return;
    rows.push({ date: s.date, startTime: s.startTime, endTime: s.endTime });
  });

  return NextResponse.json(
    { venue: me.id, from, to, busy: buildBusyIntervals(rows, from, to) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
