import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { loadAllVenuesServer } from '@/lib/venueRegistryServer';
import { conflictIdsFor } from '@/lib/venueConflicts';
import { buildBusyIntervals, daysBetween, intersectBusy, isIsoDate, MAX_RANGE_DAYS, type BusyRow } from '@/lib/csHubAvailability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/cs-hub/availability?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Authorization: Bearer <CS_HUB_SECRET>
 *
 * One URL for the whole company (Heidi 2026-12-06: the CS Hub has a
 * single API-URL field and no venue dimension). The standard `busy`
 * field holds the times when EVERY venue is taken — the only honest
 * company-wide answer the format allows — and `venues` carries each
 * venue's own busy intervals for a reader that looks at extra fields.
 * Per-venue feeds stay at /api/cs-hub/availability/<venueId>.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CS_HUB_SECRET;
  const auth = req.headers.get('authorization') || '';
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const from = req.nextUrl.searchParams.get('from');
  const to = req.nextUrl.searchParams.get('to');
  if (!isIsoDate(from) || !isIsoDate(to) || daysBetween(from, to) < 0) {
    return NextResponse.json({ error: 'from and to must be YYYY-MM-DD with from <= to' }, { status: 400 });
  }
  if (daysBetween(from, to) > MAX_RANGE_DAYS) {
    return NextResponse.json({ error: `range too long (max ${MAX_RANGE_DAYS} days)` }, { status: 400 });
  }

  const all = await loadAllVenuesServer();
  const active = all.filter((v) => v.active !== false);
  const isProd = process.env.VERCEL_ENV === 'production';

  const snap = await adminDb.collection('blocked_slots')
    .where('date', '>=', from)
    .where('date', '<=', to)
    .get();
  const rowsByVenue = new Map<string, BusyRow[]>();
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as { venueId?: string; date?: string; startTime?: string; endTime?: string; isTest?: boolean };
    if (!s.venueId || (isProd && s.isTest)) return;
    if (typeof s.date !== 'string' || typeof s.startTime !== 'string' || typeof s.endTime !== 'string') return;
    const list = rowsByVenue.get(s.venueId) || [];
    list.push({ date: s.date, startTime: s.startTime, endTime: s.endTime });
    rowsByVenue.set(s.venueId, list);
  });

  const venues = active.map((v) => {
    const rows = conflictIdsFor(v.id, all).flatMap((id) => rowsByVenue.get(id) || []);
    return { id: v.id, name: v.name, busy: buildBusyIntervals(rows, from, to) };
  });

  return NextResponse.json(
    {
      from, to,
      busy: intersectBusy(venues.map((v) => v.busy)),
      venues,
      note: 'busy = every venue taken; see venues[] for each venue; per-venue feed at /api/cs-hub/availability/<id>',
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
