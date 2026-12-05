import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { loadAllVenuesServer } from '@/lib/venueRegistryServer';
import { conflictIdsFor } from '@/lib/venueConflicts';
import { getHoliday } from '@/lib/hkHolidays';
import { resolvePeakRule, effectiveMinHours, effectiveMinGuests } from '@/lib/peakDayRules';
import type { PeakDayConfig } from '@/types';
import {
  buildBusyIntervals, daysBetween, intersectBusy, isIsoDate, freeWindows, bookableStarts, eachDate,
  MAX_RANGE_DAYS, MAX_HOURS, CLEANING_BUFFER_MIN, START_STEP_MIN, type BusyRow,
} from '@/lib/csHubAvailability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Weekend pricing tier, as the booking page decides it: Fri, Sat, a
 *  public holiday, or the eve of one. */
function calendarWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (day === 5 || day === 6) return true;
  if (getHoliday(date)?.type === 'public') return true;
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return getHoliday(next.toISOString().slice(0, 10))?.type === 'public';
}

/**
 * GET /api/cs-hub/availability?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Authorization: Bearer <CS_HUB_SECRET>
 *
 * One URL for the whole company (Heidi 2026-12-06: the CS Hub has a
 * single API-URL field and its format has no venue dimension).
 *   busy      — times when EVERY venue is taken (the format's own field)
 *   venues[]  — per venue: busy, free gaps, and per date the minimum
 *               hours / guests that apply (weekend tier, 特別日子) plus
 *               the start times a customer could actually pick, computed
 *               with the website's own rule (08:00–23:45 every 15 min,
 *               booking + 60-min cleaning buffer must be free).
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
  const dates = eachDate(from, to);

  const [slotSnap, peakSnap] = await Promise.all([
    adminDb.collection('blocked_slots').where('date', '>=', from).where('date', '<=', to).get(),
    adminDb.collection('peak_days').where('date', '>=', from).where('date', '<=', to).get(),
  ]);
  const rowsByVenue = new Map<string, BusyRow[]>();
  slotSnap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as { venueId?: string; date?: string; startTime?: string; endTime?: string; isTest?: boolean };
    if (!s.venueId || (isProd && s.isTest)) return;
    if (typeof s.date !== 'string' || typeof s.startTime !== 'string' || typeof s.endTime !== 'string') return;
    const list = rowsByVenue.get(s.venueId) || [];
    list.push({ date: s.date, startTime: s.startTime, endTime: s.endTime });
    rowsByVenue.set(s.venueId, list);
  });
  const peakByDate = new Map<string, PeakDayConfig>();
  peakSnap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    peakByDate.set(d.id, { ...(d.data() as PeakDayConfig), date: d.id });
  });

  const venues = active.map((v) => {
    const rows = conflictIdsFor(v.id, all).flatMap((id) => rowsByVenue.get(id) || []);
    const busy = buildBusyIntervals(rows, from, to);
    const days: Record<string, { weekendRate: boolean; peak: boolean; minHours: number; minGuests: number; starts: string[] }> = {};
    for (const date of dates) {
      const rule = resolvePeakRule(peakByDate.get(date), v.id);
      const weekend = calendarWeekend(date) || !!rule?.forceWeekendRate;
      const minHours = effectiveMinHours(weekend ? v.minHours.weekend : v.minHours.weekday, rule);
      const baseGuests = v.minGuests ? (weekend ? v.minGuests.weekend : v.minGuests.weekday) : v.capacity.min;
      const minGuests = effectiveMinGuests(baseGuests, rule);
      days[date] = { weekendRate: weekend, peak: !!rule, minHours, minGuests, starts: bookableStarts(busy, date, minHours) };
    }
    return {
      id: v.id,
      name: v.name,
      capacity: v.capacity,
      busy,
      free: freeWindows(busy, from, to),
      days,
    };
  });

  return NextResponse.json(
    {
      from, to,
      busy: intersectBusy(venues.map((v) => v.busy)),
      rules: {
        startTimes: '08:00-23:45', startStepMin: START_STEP_MIN, maxHours: MAX_HOURS,
        cleaningBufferMin: CLEANING_BUFFER_MIN, overnight: true, timezone: '+08:00',
      },
      venues,
      note: 'busy = every venue taken. Use venues[].days[date].starts for what a customer can book; per-venue feed at /api/cs-hub/availability/<id>',
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
