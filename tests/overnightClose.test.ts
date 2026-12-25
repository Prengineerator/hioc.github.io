import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const earn = vi.fn();
const stock = vi.fn();
const broadcast = vi.fn();
vi.mock('@/lib/loyalty/ledger', () => ({ earnForOrder: (id: string) => earn(id) }));
vi.mock('@/lib/inventory/server', () => ({ consumeStockForOrder: (id: string, a: unknown) => stock(id, a) }));
vi.mock('@/lib/realtime/broadcast', () => ({ broadcastOrderEvent: (id: string, s: string) => broadcast(id, s) }));

const { closePaidOrdersLeftOpen, OVERNIGHT_CLOSE_REASON } = await import('@/lib/orders/overnightClose');

// 2026-12-01 10:00 IST = 04:30 UTC. IST day starts 2026-11-30T18:30:00Z.
const NOW = new Date('2026-12-01T04:30:00.000Z');

type Row = Record<string, unknown>;
const st: {
  rows: Row[];
  filters: [string, ...unknown[]][];
  updates: { patch: Row; where: [string, unknown][] }[];
  events: Row[];
  raceLost: Set<string>;
  failUpdate: Set<string>;
  missingColumns: boolean;
  queries: number;
  limit: number;
} = { rows: [], filters: [], updates: [], events: [], raceLost: new Set(), failUpdate: new Set(), missingColumns: false, queries: 0, limit: 0 };

function admin() {
  return {
    from: (table: string) => {
      if (table === 'order_status_events') {
        return { insert: (r: Row) => (st.events.push(r), Promise.resolve({ error: null })) };
      }
      const q: Record<string, unknown> = {};
      const where: [string, unknown][] = [];
      let patch: Row | null = null;
      const f = (name: string) => (...a: unknown[]) => {
        if (!patch) st.filters.push([name, ...a]);
        if (name === 'eq' && patch) where.push([a[0] as string, a[1]]);
        return q;
      };
      Object.assign(q, {
        select: () => q,
        eq: f('eq'),
        in: f('in'),
        lt: f('lt'),
        lte: f('lte'),
        order: f('order'),
        update: (p: Row) => ((patch = p), (st.updates.push({ patch: p, where }), q)),
        limit: (n: number) => {
          st.queries++;
          st.limit = n;
          return {
            eq: (...a: unknown[]) => (st.filters.push(['eq', ...a]), {
              lte: (...b: unknown[]) => {
                st.filters.push(['lte', ...b]);
                return st.missingColumns
                  ? Promise.resolve({ data: null, error: { code: '42703', message: 'column does not exist' } })
                  : Promise.resolve({ data: st.rows, error: null });
              },
            }),
            then: (res: (v: unknown) => unknown) => res({ data: st.rows, error: null }),
          };
        },
        maybeSingle: () => {
          const id = where.find((w) => w[0] === 'id')![1] as string;
          if (st.failUpdate.has(id)) return Promise.resolve({ data: null, error: { code: 'XX', message: 'boom' } });
          return Promise.resolve({ data: st.raceLost.has(id) ? null : { id }, error: null });
        },
      });
      return q;
    },
  } as never;
}

const row = (id: string, over: Row = {}): Row => ({
  id, status: 'ready', version: 3, payment_status: 'paid', order_kind: 'menu', balance_due_inr: 0,
  order_type: 'takeaway', total_inr: 431, ...over,
});

beforeEach(() => {
  Object.assign(st, { rows: [], filters: [], updates: [], events: [], raceLost: new Set(), failUpdate: new Set(), missingColumns: false, queries: 0 });
  vi.clearAllMocks();
  earn.mockResolvedValue(43);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('closePaidOrdersLeftOpen', () => {
  it('queries paid menu orders in open statuses before both day and 4h bounds, oldest first', async () => {
    await closePaidOrdersLeftOpen(admin(), NOW);
    expect(st.filters).toContainEqual(['eq', 'payment_status', 'paid']);
    expect(st.filters).toContainEqual(['in', 'status', ['accepted', 'preparing', 'ready']]);
    expect(st.filters).toContainEqual(['eq', 'order_kind', 'menu']);
    expect(st.filters).toContainEqual(['lte', 'balance_due_inr', 0]);
    expect(st.filters).toContainEqual(['order', 'created_at', { ascending: true }]);
    // 10:00 IST: the IST day start (04:30Z - 10h = 2026-11-30T18:30Z) is earlier than now-4h (00:30Z).
    expect(st.filters).toContainEqual(['lt', 'created_at', '2026-11-30T18:30:00.000Z']);
  });

  it('uses the 4-hour bound when it is earlier than the IST day start', async () => {
    // 02:00 IST on the 1st (20:30Z): now-4h = 16:30Z the same evening, before day start 18:30Z.
    await closePaidOrdersLeftOpen(admin(), new Date('2026-11-30T20:30:00.000Z'));
    expect(st.filters).toContainEqual(['lt', 'created_at', '2026-11-30T16:30:00.000Z']);
  });

  it('closes a qualifying ₹431 order: guarded update, system event, 43 Beanies, stock, broadcast', async () => {
    st.rows = [row('o1', { status: 'preparing' })];
    const r = await closePaidOrdersLeftOpen(admin(), NOW);
    expect(r).toEqual({ checked: 1, completed: 1, stoppedEarly: false });
    expect(st.updates[0].patch).toEqual({ status: 'completed', version: 4 });
    expect(st.updates[0].where).toEqual([['id', 'o1'], ['version', 3], ['status', 'preparing'], ['payment_status', 'paid']]);
    expect(st.events).toEqual([
      {
        order_id: 'o1', from_status: 'preparing', to_status: 'completed', actor_id: null, actor_role: 'system',
        reason: 'Closed automatically: paid order left open overnight',
      },
    ]);
    expect(OVERNIGHT_CLOSE_REASON).toBe('Closed automatically: paid order left open overnight');
    expect(earn).toHaveBeenCalledWith('o1');
    expect(stock).toHaveBeenCalledWith('o1', null);
    expect(broadcast).toHaveBeenCalledWith('o1', 'completed');
    const src = readFileSync(path.resolve(__dirname, '../lib/orders/overnightClose.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]@\/lib\/notifications\//);
    expect(src).not.toMatch(/from\s+['"]@\/lib\/feedback\//);
  });

  it('reads at most 25 orders per run', async () => {
    await closePaidOrdersLeftOpen(admin(), NOW);
    expect(st.limit).toBe(25);
  });

  it('stops starting orders once the time budget is spent, and says so', async () => {
    st.rows = [row('o1'), row('o2'), row('o3')];
    let t = 0;
    // The clock advances 3s on every read: start 0, o1 at 3s, o2 at 6s, o3 at 9s (>= 8s).
    const clock = () => (t += 3000) - 3000;
    const r = await closePaidOrdersLeftOpen(admin(), NOW, { budgetMs: 8000, clock });
    expect(r).toEqual({ checked: 2, completed: 2, stoppedEarly: true });
    expect(st.updates.map((u) => u.where[0][1])).toEqual(['o1', 'o2']);
  });

  it('does not report stoppedEarly when the budget is not reached', async () => {
    st.rows = [row('o1')];
    const r = await closePaidOrdersLeftOpen(admin(), NOW, { clock: () => 0 });
    expect(r.stoppedEarly).toBe(false);
  });

  it('a lost version race writes no event and earns nothing', async () => {
    st.rows = [row('o1')];
    st.raceLost.add('o1');
    const r = await closePaidOrdersLeftOpen(admin(), NOW);
    expect(r.completed).toBe(0);
    expect(st.events).toEqual([]);
    expect(earn).not.toHaveBeenCalled();
    expect(stock).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('one failing order does not stop the next', async () => {
    st.rows = [row('o1'), row('o2')];
    st.failUpdate.add('o1');
    const r = await closePaidOrdersLeftOpen(admin(), NOW);
    expect(r).toEqual({ checked: 2, completed: 1, stoppedEarly: false });
    expect(earn).toHaveBeenCalledTimes(1);
    expect(earn).toHaveBeenCalledWith('o2');
    expect(console.error).toHaveBeenCalledWith('overnight close: order failed', 'o1', expect.any(String));
  });

  it('skips an order the state machine refuses (balance owed) and a pass sale', async () => {
    st.rows = [row('o1', { balance_due_inr: 150 }), row('o2', { order_kind: 'coffee_pass' })];
    const r = await closePaidOrdersLeftOpen(admin(), NOW);
    expect(r.completed).toBe(0);
    expect(st.updates).toEqual([]);
  });

  it('on a database without order_kind / balance_due_inr, treats absent as menu and nothing owed', async () => {
    st.missingColumns = true;
    st.rows = [row('o1')];
    delete st.rows[0].order_kind;
    delete st.rows[0].balance_due_inr;
    const r = await closePaidOrdersLeftOpen(admin(), NOW);
    expect(st.queries).toBe(2);
    expect(r.completed).toBe(1);
  });

  it('throws when the query itself fails for another reason', async () => {
    const bad = {
      from: () => {
        const q: Record<string, unknown> = {};
        for (const k of ['select', 'eq', 'in', 'lt', 'order']) q[k] = () => q;
        q.limit = () => ({ eq: () => ({ lte: () => Promise.resolve({ data: null, error: { code: '500', message: 'x' } }) }) });
        return q;
      },
    } as never;
    await expect(closePaidOrdersLeftOpen(bad, NOW)).rejects.toThrow();
  });
});
