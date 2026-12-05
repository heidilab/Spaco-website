import { describe, expect, it } from 'vitest';
import { bookingEnd, bookingUrl, parseQuoteParams, siteOrigin, startRanges, zhDate } from './csHubQuote';

describe('csHubQuote', () => {
  it('parses a good query', () => {
    const r = parseQuoteParams(new URLSearchParams('venue=cwb&date=2026-12-20&start=18:00&hours=5&guests=25&extras=bbq-standard,bbq-grill:2&code=xmas10'));
    expect(r.errors).toEqual([]);
    expect(r.params).toEqual({ venue: 'cwb', date: '2026-12-20', start: '18:00', hours: 5, guests: 25, extras: [{ id: 'bbq-standard', quantity: 0 }, { id: 'bbq-grill', quantity: 2 }], code: 'XMAS10' });
  });
  it('reports every bad parameter in Chinese', () => {
    const r = parseQuoteParams(new URLSearchParams('date=2026-02-30&start=18:10&hours=15&guests=0&extras=bad*'));
    expect(r.params).toBeUndefined();
    expect(r.errors.length).toBe(6);
  });
  it('computes the end, overnight when needed', () => {
    expect(bookingEnd('2026-12-20', '18:00', 5)).toEqual({ endTime: '23:00', endDate: '2026-12-20', overnight: false });
    expect(bookingEnd('2026-12-31', '22:15', 4.5)).toEqual({ endTime: '02:45', endDate: '2027-01-01', overnight: true });
  });
  it('formats dates and the booking link', () => {
    expect(zhDate('2026-12-20')).toBe('12 月 20 日（星期日）');
    expect(bookingUrl('https://spacohk.com', 'causeway-bay', { venue: 'cwb', date: '2026-12-20', start: '18:00', hours: 5, guests: 25, extras: [{ id: 'bbq-standard', quantity: 0 }], code: null }))
      .toBe('https://spacohk.com/zh/book/causeway-bay?date=2026-12-20&start=18%3A00&hours=5&guests=25&extras=bbq-standard');
  });

  it('compresses start times into ranges and picks the site origin', () => {
    expect(startRanges(['08:00', '08:15', '08:30', '14:00', '19:00', '19:15'])).toBe('08:00–08:30、14:00、19:00–19:15');
    expect(startRanges([])).toBe('');
    expect(siteOrigin('production')).toBe('https://spacohk.com');
    expect(siteOrigin('preview')).toBe('https://spaco-test.vercel.app');
  });
});
