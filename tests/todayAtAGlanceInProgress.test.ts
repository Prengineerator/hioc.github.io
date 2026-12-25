import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

type Call = { method: string; args: unknown[] };
const state: {
  calls: Record<string, Call[]>;
  ordersCount: number | null;
} = { calls: {}, ordersCount: 0 };

// Chainable, awaitable stand-in for a PostgREST query builder that records
// every call made on it, per table/view.
function builder(table: string) {
  const calls: Call[] = (state.calls[table] = []);
  const result =
    table === 'orders'
      ? { data: null, error: null, count: state.ordersCount }
      : { data: [], error: null };
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'gte', 'lt', 'eq']) {
    b[method] = (...args: unknown[]) => {
      calls.push({ method, args });
      return b;
    };
  }
  b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return b;
}

vi.mock('@/lib/supabase-server', () => ({
  createAdminSupabaseClient: () => ({ from: (table: string) => builder(table) }),
}));

import { getTodayAtAGlance } from '@/lib/analytics/queries';

describe('getTodayAtAGlance in-progress count', () => {
  beforeEach(() => {
    state.calls = {};
    vi.useFakeTimers();
    // 2026-12-01 01:30 IST => today in IST began at 2026-11-30T18:30:00Z.
    vi.setSystemTime(new Date('2026-11-30T20:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts only active statuses created since the start of today in IST', async () => {
    state.ordersCount = 3;
    const out = await getTodayAtAGlance();

    const calls = state.calls.orders;
    expect(calls).toContainEqual({
      method: 'in',
      args: ['status', ['received', 'accepted', 'preparing', 'ready']],
    });
    expect(calls).toContainEqual({
      method: 'gte',
      args: ['created_at', '2026-11-30T18:30:00.000Z'],
    });
    expect(out.inProgress).toBe(3);
  });

  it('returns 0 when the count is null', async () => {
    state.ordersCount = null;
    const out = await getTodayAtAGlance();
    expect(out.inProgress).toBe(0);
  });

  it('leaves the daily-sales read untouched (no created_at filter)', async () => {
    state.ordersCount = 1;
    const out = await getTodayAtAGlance();
    expect(state.calls.v_daily_sales.map((c) => c.method)).toEqual(['select', 'in']);
    expect(out.revenue.value).toBe(0);
    expect(out.orders.value).toBe(0);
    expect(out.aov.value).toBe(0);
  });
});
