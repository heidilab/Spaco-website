// Google Calendar self-heal — keep the text of events the website pushed
// in step with what the website would write today.
//
// The event text is rewritten only when its booking changes
// (`updateBookingOnCalendar` from the edit / lifecycle / remark paths).
// A change to the generator itself — a renamed add-on label such as
// `bbq-premium` "BBQ Premium Package" → "BBQ Seafood Package"
// (2026-11-13) — therefore never reached events created earlier; Heidi
// found booking 6l14DRb0IBSmzCNXG9ic still showing the old label on
// 2026-11-15. The sync cron now rebuilds the title + description of every
// future pushed event and updates Google only where the text differs.
//
// Since 2026-12-03 the same pass also deletes ghost events: an event
// whose booking is cancelled, or whose booking now points at a different
// event (staff moved it to another venue, which pushes a new event on the
// new branch's calendar and used to leave the old one behind).
//
// Firestore reads only (plus clearing a booking's `staleGoogleEvents`
// bookkeeping), and at most MAX_REFRESH_WRITES Google writes a run —
// refreshes and deletes together. Nothing here touches payments, emails,
// locks or blocked_slots.

import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin';
import { BookingRecord, UserProfile } from '@/types';
import {
  GENERATED_DESCRIPTION_PREFIXES,
  PushedEventSnapshot,
  buildEventDescription,
  buildEventSummary,
  deleteCalendarEvent,
  updateBookingOnCalendar,
} from './googleCalendar';

/** Google writes per cron run (every 15 min). A rename that touches
 *  every future event catches up over a few runs instead of one burst. */
export const MAX_REFRESH_WRITES = 20;

export type RefreshSkipReason =
  | 'booking_missing'   // event points at a booking that no longer exists
  | 'not_live'          // test / unpaid (a cancelled booking's event is a ghost — removed)
  | 'event_mismatch'    // booking has no event id of its own; left for a person to judge
  | 'past'              // booking already over
  | 'write_cap';        // stale, but this run's write budget is spent

/** Why a website-pushed event is a ghost nobody wants on the calendar. */
export type OrphanReason =
  | 'booking_dead'      // the booking was cancelled / never paid
  | 'replaced';         // the booking's current event is a different one (venue change)

export interface RefreshResult {
  candidates: number;
  refreshed: number;
  unchanged: number;
  /** Ghost events deleted from Google (counts against the write cap). */
  removed: number;
  removedBy: Partial<Record<OrphanReason, number>>;
  skipped: number;
  skippedBy: Partial<Record<RefreshSkipReason, number>>;
  errors: number;
  /** Dry run only: the events a real run would rewrite (ids and slot,
   *  no customer data). */
  stale?: Array<{ bookingId: string; eventId: string; venueId: string; date: string }>;
  /** Dry run only: the ghost events a real run would delete. */
  orphans?: Array<{ bookingId: string; eventId: string; calendarId: string; reason: OrphanReason }>;
}

export interface RefreshDecision {
  action: 'refresh' | 'unchanged';
  /** Lines on the Google event that no generator wrote (a person typed
   *  them); carried over as `notes` so a refresh does not erase them. */
  notes?: string;
}

/** Google may hand the description back HTML-rendered (`<br>` for line
 *  breaks, escaped `&`). Compare line sets, not raw strings. */
export function descriptionLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function isGeneratedLine(line: string): boolean {
  return GENERATED_DESCRIPTION_PREFIXES.some((p) => line.startsWith(p));
}

/** Pure decision: does what Google holds differ from a fresh rebuild?
 *  Human-typed extra lines alone never trigger a write; a missing or
 *  stale generated line (or a changed title) does. */
export function decideEventRefresh(
  current: { summary: string; description: string },
  rebuilt: { summary: string; description: string },
): RefreshDecision {
  const summaryChanged = current.summary.trim() !== rebuilt.summary.trim();
  const curLines = descriptionLines(current.description);
  const newLines = descriptionLines(rebuilt.description);
  const curSet = new Set(curLines);
  const newSet = new Set(newLines);
  const missing = newLines.filter((l) => !curSet.has(l));
  const extra = curLines.filter((l) => !newSet.has(l));
  const extraGenerated = extra.filter(isGeneratedLine);
  const extraHuman = extra.filter((l) => !isGeneratedLine(l));
  if (!summaryChanged && missing.length === 0 && extraGenerated.length === 0) {
    return { action: 'unchanged' };
  }
  return { action: 'refresh', notes: extraHuman.length ? extraHuman.join('\n') : undefined };
}

/** Same lookup the push paths use: profile display name first, then the
 *  name stored on the booking (guest / CS-made bookings have no profile). */
export function calendarCustomerName(b: BookingRecord, profile: UserProfile | undefined): string | undefined {
  return profile?.displayName || b.customerName || undefined;
}

function isLiveForCalendar(b: BookingRecord): boolean {
  if (b.status === 'cancelled' || b.status === 'payment_not_completed' || b.isTest) return false;
  return b.status === 'confirmed' || b.status === 'completed' || !!b.paymentVerifiedAt;
}

/** A pushed event nobody wants any more: its booking is dead, or the
 *  booking now has a different event (staff moved it to another venue
 *  and the old event was left behind — Heidi 2026-12-03). An event whose
 *  booking has NO event id is not judged here: a person may have cleared
 *  the id on purpose, and the booking stays live. */
export function orphanReason(b: BookingRecord, eventId: string): OrphanReason | null {
  if (b.status === 'cancelled' || b.status === 'payment_not_completed') return 'booking_dead';
  if (b.googleEventId && b.googleEventId !== eventId) return 'replaced';
  if (b.staleGoogleEvents?.some((s) => s.eventId === eventId)) return 'replaced';
  return null;
}

/** True once the booking's end (HKT) is behind `now`. */
function isOver(b: BookingRecord, now: Date): boolean {
  const end = Date.parse(`${b.endDate || b.date}T${b.endTime}:00+08:00`);
  return Number.isFinite(end) && end < now.getTime();
}

async function loadByIds<T>(collection: string, ids: string[]): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const unique = Array.from(new Set(ids.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 100) {
    const refs = unique.slice(i, i + 100).map((id) => adminDb.collection(collection).doc(id));
    const snaps = await adminDb.getAll(...refs);
    for (const s of snaps) if (s.exists) out.set(s.id, { id: s.id, ...s.data() } as T);
  }
  return out;
}

/** Rebuild the text of every pushed event and update Google where it
 *  differs. Counts only — no customer data — are logged and kept on
 *  `system/calendar_sync.refresh` for the admin status page. */
export async function refreshStaleBookingEvents(
  redirectUri: string,
  events: PushedEventSnapshot[],
  opts: { maxWrites?: number; now?: Date; dryRun?: boolean } = {},
): Promise<RefreshResult> {
  const maxWrites = opts.maxWrites ?? MAX_REFRESH_WRITES;
  const now = opts.now ?? new Date();
  const result: RefreshResult = { candidates: events.length, refreshed: 0, unchanged: 0, removed: 0, removedBy: {}, skipped: 0, skippedBy: {}, errors: 0 };
  if (opts.dryRun) { result.stale = []; result.orphans = []; }
  const writesUsed = () => result.refreshed + result.removed;
  const skip = (reason: RefreshSkipReason) => {
    result.skipped++;
    result.skippedBy[reason] = (result.skippedBy[reason] || 0) + 1;
  };

  const bookings = await loadByIds<BookingRecord>('bookings', events.map((e) => e.bookingId));
  const profiles = await loadByIds<UserProfile>(
    'users',
    Array.from(bookings.values()).map((b) => b.userId).filter((u): u is string => !!u),
  );

  for (const ev of events) {
    const booking = bookings.get(ev.bookingId);
    if (!booking) { skip('booking_missing'); continue; }

    // Ghosts first: deleted from the calendar they were found on.
    const orphan = orphanReason(booking, ev.eventId);
    if (orphan) {
      if (opts.dryRun) {
        result.orphans!.push({ bookingId: booking.id, eventId: ev.eventId, calendarId: ev.calendarId, reason: orphan });
        continue;
      }
      if (writesUsed() >= maxWrites) { skip('write_cap'); continue; }
      try {
        await deleteCalendarEvent(redirectUri, { calendarId: ev.calendarId, eventId: ev.eventId });
        result.removed++;
        result.removedBy[orphan] = (result.removedBy[orphan] || 0) + 1;
        if (booking.staleGoogleEvents?.some((s) => s.eventId === ev.eventId)) {
          // Bookkeeping only — the event is gone either way.
          const left = booking.staleGoogleEvents.filter((s) => s.eventId !== ev.eventId);
          try { await adminDb.collection('bookings').doc(booking.id).update({ staleGoogleEvents: left.length ? left : FieldValue.delete() }); }
          catch { /* cleared on the next pass */ }
        }
      } catch (err) {
        result.errors++;
        console.warn(`[gcal-refresh] delete of ghost event for booking ${ev.bookingId} failed:`, err instanceof Error ? err.message : err);
      }
      continue;
    }

    if (!isLiveForCalendar(booking)) { skip('not_live'); continue; }
    if (booking.googleEventId !== ev.eventId) { skip('event_mismatch'); continue; }
    if (isOver(booking, now)) { skip('past'); continue; }

    try {
      const customerName = calendarCustomerName(booking, booking.userId ? profiles.get(booking.userId) : undefined);
      const rebuilt = {
        summary: await buildEventSummary(booking, customerName),
        description: buildEventDescription(booking, customerName),
      };
      const decision = decideEventRefresh(ev, rebuilt);
      if (decision.action === 'unchanged') { result.unchanged++; continue; }
      if (opts.dryRun) {
        result.stale!.push({ bookingId: booking.id, eventId: ev.eventId, venueId: booking.venueId, date: booking.date });
        continue;
      }
      if (writesUsed() >= maxWrites) { skip('write_cap'); continue; }
      await updateBookingOnCalendar(redirectUri, { booking, customerName, notes: decision.notes });
      result.refreshed++;
    } catch (err) {
      result.errors++;
      console.warn(`[gcal-refresh] booking ${ev.bookingId} failed:`, err instanceof Error ? err.message : err);
    }
  }

  console.log('[gcal-refresh]', JSON.stringify({ ...result, stale: result.stale?.length, orphans: result.orphans?.length }));
  if (opts.dryRun) return result;
  try {
    await adminDb.doc('system/calendar_sync').set({ refresh: { ...result, at: now.toISOString() } }, { merge: true });
  } catch { /* status only — never fail the run over it */ }
  return result;
}
