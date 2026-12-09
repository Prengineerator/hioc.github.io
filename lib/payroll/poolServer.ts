import 'server-only';

// Staff Pool (docs/STAFF-POOL-SPEC.md) — reads the facts lib/payroll/pool.ts
// works from. Service-role client, so it is only ever called from route
// handlers that have already checked who is asking.
//
// The tables and payroll_run_lines.pool_* columns come from
// supabase/2026-12-staff-pool.sql, which may not be applied yet: ONLY a missing
// table (PGRST205 / 42P01) or column (42703 / PGRST204) means "no pool" so
// payroll keeps working as before. Any other error throws — reading it as an
// empty pool could let a finalize skip a withdrawal or pay one twice.

import type { createAdminSupabaseClient } from '@/lib/supabase-server';
import { fetchAll, type PageResult } from '@/lib/reports/reconcileServer';
import {
  EMPTY_POOL_FACTS,
  type PoolEmploymentFact,
  type PoolEntryFact,
  type PoolFacts,
  type PoolLineFact,
  type PoolRequestFact,
  type PoolRunFact,
  type PoolSettingFact,
} from '@/lib/payroll/pool';

type Admin = ReturnType<typeof createAdminSupabaseClient>;

export const POOL_MISSING_TABLE = 'Run supabase/2026-12-staff-pool.sql on Hioc India first.';

export function isPoolMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'PGRST205' || code === '42P01' || code === '42703' || code === 'PGRST204';
}

export interface PoolContext {
  facts: PoolFacts;
  /** False when the SQL file is not applied yet (the pool is treated as empty). */
  ready: boolean;
}

/**
 * Everything the pool maths needs. With `userId` only that person's rows are
 * read (the staff route), otherwise everyone's (owner and payroll).
 */
export async function loadPoolFacts(admin: Admin, opts: { userId?: string } = {}): Promise<PoolContext> {
  const uid = opts.userId;

  let runs: PoolRunFact[];
  try {
    runs = await fetchAll<PoolRunFact>((from, to) => {
      let q = admin
        .from('payroll_runs')
        .select('id, user_id, period_start, period_end')
        .eq('status', 'finalized');
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolRunFact>>;
    });
  } catch {
    throw new Error('Could not load payroll runs');
  }
  runs = runs.filter((r) => r.user_id);

  let employment: PoolEmploymentFact[];
  try {
    employment = await fetchAll<PoolEmploymentFact>((from, to) => {
      let q = admin.from('staff_employment').select('user_id, effective_from, effective_to, monthly_salary_inr');
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolEmploymentFact>>;
    });
  } catch {
    throw new Error('Could not load employment');
  }

  try {
    const settings = await fetchAll<PoolSettingFact>((from, to) => {
      let q = admin.from('staff_pool_settings').select('user_id, monthly_inr, effective_from');
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolSettingFact>>;
    });
    const entries = await fetchAll<PoolEntryFact>((from, to) => {
      let q = admin
        .from('staff_pool_entries')
        .select('id, user_id, amount_inr, given_on, note, removed_at')
        .is('removed_at', null);
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolEntryFact>>;
    });
    const requests = await fetchAll<PoolRequestFact>((from, to) => {
      let q = admin
        .from('staff_pool_requests')
        .select(
          'id, user_id, amount_inr, emergency_type, explanation, status, requested_at, decided_at, decision_note, paid_run_id',
        );
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolRequestFact>>;
    });
    // Filtered by run in memory (see loadAdvanceContext): an .in() over every
    // finalized run id would grow the request URL for ever.
    const finalizedIds = new Set(runs.map((r) => r.id));
    const lineRows = await fetchAll<PoolLineFact>((from, to) => {
      let q = admin
        .from('payroll_run_lines')
        .select('run_id, user_id, pool_added_inr, pool_paid_inr, pool_ff')
        .or('pool_added_inr.gt.0,pool_paid_inr.gt.0,pool_ff.eq.true');
      if (uid) q = q.eq('user_id', uid);
      return q.order('id').range(from, to) as unknown as PromiseLike<PageResult<PoolLineFact>>;
    });
    const lines = lineRows.filter((l) => finalizedIds.has(l.run_id));
    return { facts: { settings, entries, requests, lines, runs, employment }, ready: true };
  } catch (err) {
    if (!isPoolMissing(err)) throw new Error('Could not load the staff pool');
    return { facts: { ...EMPTY_POOL_FACTS, runs, employment }, ready: false };
  }
}
