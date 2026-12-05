import { describe, expect, it } from 'vitest';
import { buildBusyIntervals, daysBetween, isIsoDate } from './csHubAvailability';

describe('csHubAvailability', () => {
  it('emits HK-time ISO intervals and merges the cleaning buffer onto the booking', () => {
    const out = buildBusyIntervals([
      { date: '2026-12-08', startTime: '10:00', endTime: '14:00' },
      { date: '2026-12-08', startTime: '14:00', endTime: '15:00' },   // 60-min cleaning row
    ], '2026-12-08', '2026-12-14');
    expect(out).toEqual([{ start: '2026-12-08T10:00:00+08:00', end: '2026-12-08T15:00:00+08:00' }]);
  });

  it('joins an overnight booking stored as two per-day rows across the 23:59 seam', () => {
    const out = buildBusyIntervals([
      { date: '2026-12-09', startTime: '00:00', endTime: '02:00' },
      { date: '2026-12-08', startTime: '20:00', endTime: '23:59' },
      { date: '2026-12-09', startTime: '02:00', endTime: '03:00' },
    ], '2026-12-08', '2026-12-14');
    expect(out).toEqual([{ start: '2026-12-08T20:00:00+08:00', end: '2026-12-09T03:00:00+08:00' }]);
  });

  it('keeps separate bookings apart and sorts them', () => {
    const out = buildBusyIntervals([
      { date: '2026-12-10', startTime: '18:00', endTime: '22:00' },
      { date: '2026-12-09', startTime: '10:00', endTime: '12:00' },
      { date: '2026-12-09', startTime: '13:00', endTime: '15:00' },
    ], '2026-12-08', '2026-12-14');
    expect(out.map((i) => i.start)).toEqual([
      '2026-12-09T10:00:00+08:00', '2026-12-09T13:00:00+08:00', '2026-12-10T18:00:00+08:00',
    ]);
  });

  it('clips rows to the requested range and drops empty or malformed rows', () => {
    const out = buildBusyIntervals([
      { date: '2026-12-07', startTime: '22:00', endTime: '23:59' },   // before the range
      { date: '2026-12-08', startTime: '10:00', endTime: '10:00' },   // empty
      { date: 'bad', startTime: '10:00', endTime: '11:00' },
      { date: '2026-12-14', startTime: '22:00', endTime: '23:59' },   // last day, to midnight
    ], '2026-12-08', '2026-12-14');
    expect(out).toEqual([{ start: '2026-12-14T22:00:00+08:00', end: '2026-12-15T00:00:00+08:00' }]);
  });

  it('validates dates', () => {
    expect(isIsoDate('2026-12-08')).toBe(true);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026/12/08')).toBe(false);
    expect(daysBetween('2026-12-08', '2026-12-14')).toBe(6);
  });
});

describe('intersectBusy', () => {
  const a = [{ start: '2026-12-08T10:00:00+08:00', end: '2026-12-08T15:00:00+08:00' }];
  const b = [
    { start: '2026-12-08T09:00:00+08:00', end: '2026-12-08T11:00:00+08:00' },
    { start: '2026-12-08T14:00:00+08:00', end: '2026-12-08T18:00:00+08:00' },
  ];
  it('keeps only the times every venue is busy', async () => {
    const { intersectBusy } = await import('./csHubAvailability');
    expect(intersectBusy([a, b])).toEqual([
      { start: '2026-12-08T10:00:00+08:00', end: '2026-12-08T11:00:00+08:00' },
      { start: '2026-12-08T14:00:00+08:00', end: '2026-12-08T15:00:00+08:00' },
    ]);
  });
  it('is empty when one venue is free all along, or when there are no venues', async () => {
    const { intersectBusy } = await import('./csHubAvailability');
    expect(intersectBusy([a, b, []])).toEqual([]);
    expect(intersectBusy([])).toEqual([]);
  });
});

describe('freeWindows / bookableStarts', () => {
  const busy = [
    { start: '2026-12-08T10:00:00+08:00', end: '2026-12-08T15:00:00+08:00' },
    { start: '2026-12-08T20:00:00+08:00', end: '2026-12-09T03:00:00+08:00' },
  ];
  it('lists the gaps across the whole range, including across midnight', async () => {
    const { freeWindows } = await import('./csHubAvailability');
    expect(freeWindows(busy, '2026-12-08', '2026-12-09')).toEqual([
      { start: '2026-12-08T00:00:00+08:00', end: '2026-12-08T10:00:00+08:00' },
      { start: '2026-12-08T15:00:00+08:00', end: '2026-12-08T20:00:00+08:00' },
      { start: '2026-12-09T03:00:00+08:00', end: '2026-12-10T00:00:00+08:00' },
    ]);
  });
  it('offers only starts whose booking + cleaning buffer fit (5h min)', async () => {
    const { bookableStarts } = await import('./csHubAvailability');
    const starts = bookableStarts(busy, '2026-12-08', 5);
    // 08:00 needs 08:00–14:00 free → blocked by 10:00; 15:00 needs 15:00–21:00 → blocked by 20:00.
    expect(starts).toEqual([]);
    const starts9 = bookableStarts(busy, '2026-12-09', 5);
    expect(starts9[0]).toBe('08:00');                      // 03:00 onwards is free
    expect(starts9[starts9.length - 1]).toBe('23:45');     // overnight into 12-10 allowed
  });
  it('a 4h minimum fits 15:00 on 12-08 (15:00–20:00 incl. buffer)', async () => {
    const { bookableStarts, eachDate } = await import('./csHubAvailability');
    expect(bookableStarts(busy, '2026-12-08', 4)).toEqual(['15:00']);
    expect(eachDate('2026-12-30', '2027-01-01')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
  });
});
