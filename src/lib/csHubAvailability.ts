/**
 * CS Hub availability feed (Heidi 2026-12-06).
 *
 * Her CS app polls `GET /api/cs-hub/availability/<venueId>?from=YYYY-MM-DD&to=YYYY-MM-DD`
 * with `Authorization: Bearer <CS_HUB_SECRET>` and expects
 *   { busy: [{ start, end }], slots?: { date: [HH:MM] }, closed?: [date] }
 * where start / end are ISO strings in Hong Kong time (+08:00). We send
 * `busy` only: every blocked_slot row of the venue (and of the venues
 * that share its space) inside the range, merged into continuous
 * intervals. A row's `23:59` end means "to midnight" (overnight
 * bookings are stored as two per-day rows), so a 23:59 → 00:00 seam is
 * merged away.
 */

export interface BusyRow { date: string; startTime: string; endTime: string }
export interface BusyInterval { start: string; end: string }

export const HK_OFFSET = '+08:00';
export const MAX_RANGE_DAYS = 92;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Whole days between two ISO dates (to − from); 0 when equal. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Minutes since the start of the row's date; '23:59' and '24:00' both mean midnight. */
function toMin(t: string): number {
  const [h, m] = t.split(':').map(Number);
  const v = (h || 0) * 60 + (m || 0);
  return v >= 24 * 60 - 1 ? 24 * 60 : v;
}

function hkIso(date: string, minutes: number): string {
  // Carry past midnight onto the next calendar day.
  const dayShift = Math.floor(minutes / (24 * 60));
  const within = minutes - dayShift * 24 * 60;
  const base = new Date(`${date}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + dayShift);
  const hh = String(Math.floor(within / 60)).padStart(2, '0');
  const mm = String(within % 60).padStart(2, '0');
  return `${base.toISOString().slice(0, 10)}T${hh}:${mm}:00${HK_OFFSET}`;
}

/** Absolute minute index (days since epoch × 1440 + minutes) for sorting/merging. */
function absMin(date: string, minutes: number): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 60_000) + minutes;
}

/**
 * Sort the rows, drop empty ones, merge overlapping / touching intervals
 * and emit ISO +08:00 pairs. Rows outside [from, to] are kept only for
 * the part that falls inside the range.
 */
export function buildBusyIntervals(rows: BusyRow[], from: string, to: string): BusyInterval[] {
  const lo = absMin(from, 0);
  const hi = absMin(to, 24 * 60);
  const spans = rows
    .map((r) => {
      if (!isIsoDate(r.date)) return null;
      const s = absMin(r.date, toMin(r.startTime));
      const e = absMin(r.date, toMin(r.endTime));
      return { s: Math.max(s, lo), e: Math.min(e, hi) };
    })
    .filter((x): x is { s: number; e: number } => !!x && x.e > x.s)
    .sort((a, b) => a.s - b.s || a.e - b.e);
  const merged: { s: number; e: number }[] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp.s <= last.e) last.e = Math.max(last.e, sp.e);
    else merged.push({ ...sp });
  }
  const epochDate = (m: number) => new Date(Math.floor(m / (24 * 60)) * 86_400_000).toISOString().slice(0, 10);
  return merged.map(({ s, e }) => ({
    start: hkIso(epochDate(s), s - Math.floor(s / (24 * 60)) * 24 * 60),
    end: hkIso(epochDate(e), e - Math.floor(e / (24 * 60)) * 24 * 60),
  }));
}

/** Minutes-since-epoch span, used for set operations across venues. */
interface Span { s: number; e: number }

/** Wall-clock (HK) minute index of one of our own +08:00 ISO strings —
 *  the same scale absMin() uses, so spans and dates can be compared. */
function wallMin(iso: string): number {
  return absMin(iso.slice(0, 10), Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16)));
}

function toSpan(i: BusyInterval): Span {
  return { s: wallMin(i.start), e: wallMin(i.end) };
}

function fromSpan(sp: Span): BusyInterval {
  const iso = (m: number) => {
    const day = Math.floor(m / (24 * 60));
    return hkIso(new Date(day * 86_400_000).toISOString().slice(0, 10), m - day * 24 * 60);
  };
  return { start: iso(sp.s), end: iso(sp.e) };
}

/**
 * Times when EVERY venue is busy — the company-wide "fully booked"
 * intervals for a CS Hub source that has no venue dimension. Each
 * venue's list must already be merged and sorted (buildBusyIntervals).
 * No venues → nothing is ever fully booked.
 */
export function intersectBusy(perVenue: BusyInterval[][]): BusyInterval[] {
  if (perVenue.length === 0) return [];
  let acc: Span[] = perVenue[0].map(toSpan);
  for (const list of perVenue.slice(1)) {
    const other = list.map(toSpan);
    const next: Span[] = [];
    let i = 0, j = 0;
    while (i < acc.length && j < other.length) {
      const s = Math.max(acc[i].s, other[j].s);
      const e = Math.min(acc[i].e, other[j].e);
      if (e > s) next.push({ s, e });
      if (acc[i].e < other[j].e) i++; else j++;
    }
    acc = next;
    if (!acc.length) break;
  }
  return acc.map(fromSpan);
}

export const OPEN_FROM_MIN = 8 * 60;        // operations open 08:00
export const LAST_START_MIN = 23 * 60 + 45; // last bookable start 23:45
export const START_STEP_MIN = 15;
export const MAX_HOURS = 14;
export const CLEANING_BUFFER_MIN = 60;

/** The gaps between busy intervals inside [from 00:00, to 24:00], HK time. */
export function freeWindows(busy: BusyInterval[], from: string, to: string): BusyInterval[] {
  const lo = absMin(from, 0);
  const hi = absMin(to, 24 * 60);
  const out: Span[] = [];
  let cursor = lo;
  for (const sp of busy.map(toSpan).sort((a, b) => a.s - b.s)) {
    if (sp.s > cursor) out.push({ s: cursor, e: Math.min(sp.s, hi) });
    cursor = Math.max(cursor, sp.e);
    if (cursor >= hi) break;
  }
  if (cursor < hi) out.push({ s: cursor, e: hi });
  return out.map(fromSpan);
}

/**
 * Start times a customer could pick on `date` — the website's rule:
 * 08:00 → 23:45 every 15 min, and the booking's own window
 * (minHours + the 60-min cleaning buffer it creates) must be free.
 * A window may run past midnight (overnight bookings are allowed).
 */
export function bookableStarts(busy: BusyInterval[], date: string, minHours: number): string[] {
  const spans = busy.map(toSpan);
  const need = Math.max(1, minHours) * 60 + CLEANING_BUFFER_MIN;
  const out: string[] = [];
  for (let m = OPEN_FROM_MIN; m <= LAST_START_MIN; m += START_STEP_MIN) {
    const s = absMin(date, m);
    const e = s + need;
    if (spans.some((sp) => s < sp.e && sp.s < e)) continue;
    out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return out;
}

/** Every YYYY-MM-DD from `from` to `to` inclusive. */
export function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i <= daysBetween(from, to); i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
