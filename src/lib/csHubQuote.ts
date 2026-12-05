/**
 * CS Hub 報價 (Heidi 2026-12-06) — the pure parts of
 * GET /api/cs-hub/quote: parameter parsing, the end of the booking, and
 * the shape CS Hub reads. Prices themselves come from lib/pricing
 * (calculatePricing), the same function the website charges with.
 */

export const QUOTE_MAX_HOURS = 14;
export const QUOTE_FIRST_START_MIN = 8 * 60;
export const QUOTE_LAST_START_MIN = 23 * 60 + 45;

export interface QuoteParams {
  venue: string; date: string; start: string; hours: number; guests: number;
  /** quantity 0 = not given: the whole group for per-person items, 1 unit otherwise. */
  extras: Array<{ id: string; quantity: number }>;
  code: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function toMin(t: string): number { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); }
export function fromMin(m: number): string { return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }

/** Parse the query string; returns a list of (Chinese) problems when bad. */
export function parseQuoteParams(q: URLSearchParams): { params?: QuoteParams; errors: string[] } {
  const errors: string[] = [];
  const venue = (q.get('venue') || '').trim();
  const date = (q.get('date') || '').trim();
  const start = (q.get('start') || '').trim();
  const hours = Number(q.get('hours'));
  const guests = Number(q.get('guests'));
  if (!venue) errors.push('缺少場地代號 venue');
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) errors.push('日期 date 要係 YYYY-MM-DD');
  if (!TIME_RE.test(start)) errors.push('開始時間 start 要係 HH:MM');
  else if (toMin(start) % 15 !== 0) errors.push('開始時間要係 15 分鐘一格（例如 18:00、18:15）');
  if (!Number.isFinite(hours) || hours <= 0 || hours > QUOTE_MAX_HOURS || Math.round(hours * 4) !== hours * 4) errors.push(`時數 hours 要係 0.25 嘅倍數，最長 ${QUOTE_MAX_HOURS} 小時`);
  if (!Number.isInteger(guests) || guests <= 0 || guests > 500) errors.push('人數 guests 要係正整數');
  const extras: QuoteParams['extras'] = [];
  for (const raw of (q.get('extras') || '').split(',')) {
    const t = raw.trim();
    if (!t) continue;
    const [id, qty] = t.split(':');
    const n = qty === undefined ? 0 : Number(qty);
    if (!/^[a-z0-9-]+$/i.test(id) || (qty !== undefined && (!Number.isInteger(n) || n <= 0 || n > 99))) { errors.push(`加購項目格式錯：${t}`); continue; }
    extras.push({ id: id.toLowerCase(), quantity: n });
  }
  const code = (q.get('code') || '').trim().toUpperCase() || null;
  if (errors.length) return { errors };
  return { params: { venue, date, start, hours, guests, extras, code }, errors };
}

/** End time and end date of a booking (overnight when it crosses midnight). */
export function bookingEnd(date: string, start: string, hours: number): { endTime: string; endDate: string; overnight: boolean } {
  const endMin = toMin(start) + Math.round(hours * 60);
  const overnight = endMin >= 24 * 60;
  const d = new Date(`${date}T00:00:00Z`);
  if (overnight) d.setUTCDate(d.getUTCDate() + 1);
  return { endTime: fromMin(endMin), endDate: d.toISOString().slice(0, 10), overnight };
}

/** 2026-12-20 → 「12 月 20 日（星期日）」 for the messages CS Hub relays. */
export function zhDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const wd = ['日', '一', '二', '三', '四', '五', '六'][d.getUTCDay()];
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日（星期${wd}）`;
}

export const hk = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/** The booking page link with everything pre-filled. */
export function bookingUrl(origin: string, slug: string, p: QuoteParams): string {
  const q = new URLSearchParams({ date: p.date, start: p.start, hours: String(p.hours), guests: String(p.guests) });
  if (p.extras.length) q.set('extras', p.extras.map((e) => (e.quantity > 0 ? `${e.id}:${e.quantity}` : e.id)).join(','));
  if (p.code) q.set('code', p.code);
  return `${origin}/zh/book/${slug}?${q.toString()}`;
}

/** Compress 15-minute start times into ranges for a message:
 *  ['08:00','08:15',…,'14:00','19:00'] → 「08:00–14:00、19:00」. */
export function startRanges(starts: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < starts.length) {
    let j = i;
    while (j + 1 < starts.length && toMin(starts[j + 1]) - toMin(starts[j]) === 15) j++;
    out.push(j > i ? `${starts[i]}–${starts[j]}` : starts[i]);
    i = j + 1;
  }
  return out.join('、');
}

/** Where bookingUrl points: the live site, or the one test address Heidi uses. */
export function siteOrigin(env: string | undefined): string {
  return env === 'production' ? 'https://spacohk.com' : 'https://spaco-test.vercel.app';
}
