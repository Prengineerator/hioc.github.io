import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingColumnError } from '@/lib/api/postgrest';
import { canTransition } from '@/lib/orders/stateMachine';
import { balanceOf } from '@/lib/orders/paidChange';
import { earnForOrder } from '@/lib/loyalty/ledger';
import { consumeStockForOrder } from '@/lib/inventory/server';
import { broadcastOrderEvent } from '@/lib/realtime/broadcast';
import type { OrderStatus, OrderType, PaymentStatus } from '@/lib/types';

// Overnight close (docs/OVERNIGHT-CLOSE-SPEC.md). A paid menu order staff left
// Accepted/Preparing/Ready from a past day is marked Completed by the system:
// Beanies credited, stock deducted, status page told. It sends NOTHING to the
// customer (OC-6) — deliberately no notification, bill, feedback or Beanies
// message is imported here.

export const OVERNIGHT_CLOSE_REASON = 'Closed automatically: paid order left open overnight';
const MIN_AGE_MS = 4 * 60 * 60 * 1000; // OC-2
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const RUN_LIMIT = 25; // bounded per run, oldest first; the next run takes the rest
export const DEFAULT_BUDGET_MS = 8_000; // real-clock time budget per run
const OPEN_STATUSES = ['accepted', 'preparing', 'ready'] as const;

// Same arithmetic as startOfTodayIstIso() in lib/api/date.ts, but for an
// injected `now` (that helper reads the clock and is left unchanged).
function startOfIstDayIso(now: Date): string {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS).toISOString();
}

type Row = Record<string, unknown> & { id: string; status: string; version: number };

export async function closePaidOrdersLeftOpen(
  admin: SupabaseClient,
  now: Date,
  // `clock` / `budgetMs` measure real elapsed time (not `now`, the business
  // time behind the IST and 4-hour bounds); injectable for tests.
  options: { budgetMs?: number; clock?: () => number } = {},
): Promise<{ checked: number; completed: number; stoppedEarly: boolean }> {
  const result = { checked: 0, completed: 0, stoppedEarly: false };
  const clock = options.clock ?? Date.now;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = clock();
  // Before both bounds: the earlier of "start of today IST" and "4 hours ago".
  const cutoff = new Date(
    Math.min(Date.parse(startOfIstDayIso(now)), now.getTime() - MIN_AGE_MS),
  ).toISOString();

  const base = () =>
    admin
      .from('orders')
      .select('*')
      .eq('payment_status', 'paid')
      .in('status', [...OPEN_STATUSES])
      .lt('created_at', cutoff)
      .order('created_at', { ascending: true })
      .limit(RUN_LIMIT);

  let { data, error } = await base().eq('order_kind', 'menu').lte('balance_due_inr', 0);
  if (error && isMissingColumnError(error)) {
    // Database without order_kind / balance_due_inr: absent = an ordinary menu
    // order with nothing owed. Re-read without those filters.
    ({ data, error } = await base());
  }
  if (error) throw new Error(`overnight close: query failed (${error.code ?? 'unknown'})`);

  for (const row of (data ?? []) as Row[]) {
    // Re-check what the query already filtered (also covers the degraded read).
    if (row.order_kind !== undefined && row.order_kind !== 'menu') continue;
    if (clock() - startedAt >= budgetMs) {
      result.stoppedEarly = true;
      console.error(`overnight close: time budget spent, stopping early (${result.completed} completed of ${data?.length ?? 0} read)`);
      break;
    }
    result.checked++;
    try {
      if (await closeOne(admin, row)) result.completed++;
    } catch (e) {
      console.error('overnight close: order failed', row.id, e instanceof Error ? e.message : 'error');
    }
  }
  return result;
}

async function closeOne(admin: SupabaseClient, row: Row): Promise<boolean> {
  const from = row.status as OrderStatus;
  const check = canTransition(from, 'completed', 'system', undefined, {
    orderType: row.order_type as OrderType,
    paymentStatus: row.payment_status as PaymentStatus,
    balanceDueInr: balanceOf(row as { balance_due_inr?: number | null }),
  });
  if (!check.ok) return false;

  // Version-guarded, like the abandoned-payment cancel: never overwrites a
  // change staff made at the same moment.
  const { data: updated, error } = await admin
    .from('orders')
    .update({ status: 'completed', version: row.version + 1 })
    .eq('id', row.id)
    .eq('version', row.version)
    .eq('status', from)
    // A refund writes payment_status without bumping version, so guard on it too.
    .eq('payment_status', 'paid')
    .select('id')
    .maybeSingle();
  if (error) throw new Error('update failed');
  if (!updated) return false;

  const { error: eventError } = await admin.from('order_status_events').insert({
    order_id: row.id,
    from_status: from,
    to_status: 'completed',
    actor_id: null,
    actor_role: 'system',
    reason: OVERNIGHT_CLOSE_REASON,
  });
  if (eventError) console.error('overnight close: event insert failed', row.id);

  await earnForOrder(row.id);
  await consumeStockForOrder(row.id, null);
  await broadcastOrderEvent(row.id, 'completed');
  return true;
}
