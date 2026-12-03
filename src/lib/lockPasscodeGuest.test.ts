// A CS-made / guest booking has `userId: null`. Reading `users/null`
// threw "documentPath is not a valid resource path" (Firestore), so the
// morning sweep listed the booking as failed every day (Heidi 2026-12-03
// — four bookings in one alert). The contact now falls back to the
// email staff typed on the booking; the alert itself names the branch,
// date and time and explains the failure in plain words.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  booking: {} as Record<string, unknown>,
  reminders: [] as Array<Record<string, unknown>>,
  sent: [] as Array<{ to: string }>,
  updates: [] as unknown[],
}));

vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    collection: (name: string) => ({
      doc: (id: string) => {
        // What the real Admin SDK does with a null / empty id.
        if (typeof id !== 'string' || !id) throw new Error('Value for argument "documentPath" is not a valid resource path. Path must be a non-empty string.');
        return {
          get: async () => name === 'bookings'
            ? { exists: true, id, data: () => state.booking }
            : { exists: false, id, data: () => undefined },
          update: async (patch: unknown) => { state.updates.push(patch); },
        };
      },
    }),
  },
}));
vi.mock('./venueRegistryServer', () => ({
  resolveVenueServer: async () => ({ id: 'tst', name: { zh: '尖沙咀', en: 'TST' }, address: { zh: '', en: '' } }),
  loadAllVenuesServer: async () => [],
}));
vi.mock('./content', () => ({ getSiteContent: async () => null }));
vi.mock('./emailAutomations', () => ({ sendAutomatedEmail: async (m: { to: string }) => { state.sent.push(m); return { sent: true }; } }));
vi.mock('./ttlock', () => ({
  addKeyboardPasscode: async () => ({ passcode: '111111', keyboardPwdId: 1 }),
  deleteKeyboardPasscode: async () => {},
  isTTLockConfigured: () => true,
}));
vi.mock('./email', () => ({
  buildLockPasscodeEmail: () => ({ subject: 'p', html: '' }),
  buildBalanceDueReminderEmail: (p: Record<string, unknown>) => { state.reminders.push(p); return { subject: 'r', html: '' }; },
}));

import { processBookingForLockAccess, explainLockFailure, lockFailureAlertHtml } from './lockPasscode';

function tomorrowHkt(): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000 + 8 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

beforeEach(() => {
  state.reminders.length = 0; state.sent.length = 0; state.updates.length = 0;
  state.booking = {
    userId: null, customerEmail: 'guest@example.com', customerName: 'Guest Chan',
    venueId: 'tst', branchSlug: 'tsim-sha-tsui', status: 'confirmed',
    date: tomorrowHkt(), startTime: '23:30', endTime: '23:59', balanceDue: 500,
  };
});

describe('guest booking (userId null) in the passcode sweep', () => {
  it('sends the balance reminder to the email on the booking instead of failing', async () => {
    const r = await processBookingForLockAccess('g1');
    expect(r).toEqual({ bookingId: 'g1', action: 'reminded', reason: 'balance-due' });
    expect(state.sent.map((m) => m.to)).toEqual(['guest@example.com']);
    expect(state.reminders[0].customerName).toBe('Guest Chan');
  });

  it('emails a pending passcode to the booking email', async () => {
    state.booking.balanceDue = 0;
    state.booking.lockPasscode = { passcode: '123456', emailSentAt: null, validFrom: 1, validTo: 2 };
    const r = await processBookingForLockAccess('g2');
    expect(r).toEqual({ bookingId: 'g2', action: 'emailed', reason: 'email-pending' });
    expect(state.sent.map((m) => m.to)).toEqual(['guest@example.com']);
  });

  it('reports no-contact (not a crash) when the booking has no email at all', async () => {
    state.booking.customerEmail = '';
    const r = await processBookingForLockAccess('g3');
    expect(r.action).toBe('error');
    expect(r.reason).toBe('no-contact');
  });
});

describe('explainLockFailure', () => {
  it('turns the raw sweep codes into plain words with a next step', () => {
    const gateway = explainLockFailure('generation-failed', '[ttlock] addKeyboardPasscode failed: -2012 The Device is not connected to any Gateway.');
    expect(gateway.what).toContain('Gateway');
    expect(gateway.todo).toContain('重試');
    const code1 = explainLockFailure('generation-failed', '[ttlock] addKeyboardPasscode failed: 1 failed or means no');
    expect(code1.what).toContain('錯誤碼 1');
    const profile = explainLockFailure('email-failed', 'Value for argument "documentPath" is not a valid resource path. Path must be a non-empty string.');
    expect(profile.what).toContain('無會員帳號');
    expect(explainLockFailure('balance-reminder-failed', 'x').what).toContain('尾數');
    expect(explainLockFailure('no-lockid', '').todo).toContain('分店管理');
    expect(explainLockFailure('something-new', '').what).toContain('something-new');
  });
});

describe('lockFailureAlertHtml', () => {
  it('names the branch, date and time of every booking and links it', () => {
    const html = lockFailureAlertHtml([
      { bookingId: 'PNEeRdXZabcd', reason: 'email-failed', error: 'Value for argument "documentPath" is not a valid resource path.', venueName: '尖沙咀', date: '2026-12-04', startTime: '14:00', endTime: '18:00', customerName: 'Guest Chan' },
      { bookingId: 'fF7T6EC4wxyz', reason: 'generation-failed', error: '-2012 The Device is not connected to any Gateway.', venueName: '灣仔', date: '2026-12-05', startTime: '19:00', endTime: '23:00' },
    ], 'https://spacohk.com');
    expect(html).toContain('尖沙咀 · 2026-12-04 14:00–18:00');
    expect(html).toContain('灣仔 · 2026-12-05 19:00–23:00');
    expect(html).toContain('https://spacohk.com/zh/admin/bookings/PNEeRdXZabcd');
    expect(html).toContain('#PNEeRdXZ');
    expect(html).toContain('Guest Chan');
    expect(html).toContain('發生咩事：');
    expect(html).toContain('點處理：');
    expect(html).toContain('Gateway');
    // The raw text stays, small, for debugging.
    expect(html).toContain('技術資料：');
  });
});
