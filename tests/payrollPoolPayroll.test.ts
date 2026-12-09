import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newDb, makeAdmin, seedRequest, type PoolDb, type Row } from './stubs/poolDb';

// /api/owner/payroll with the Staff Pool: finalize adds to the pool, pays the
// approved withdrawals (and the F&F payout), marks the requests, and freezes it;
// a reversal reverts the balance and requests; and payroll still computes when
// the pool tables or columns are missing.

const U = 'staff-1';
let db: PoolDb = newDb();

vi.mock('@/lib/supabase-server', () => ({
  createServerSupabaseClient: () => ({}),
  createAdminSupabaseClient: () => makeAdmin(db),
}));
vi.mock('@/lib/api/auth', () => ({ getOwnerUser: () => Promise.resolve({ id: 'owner-1' }) }));
vi.mock('@/lib/payroll/payslipEmail', () => ({ sendPayslipsForRun: () => Promise.resolve([]) }));
vi.mock('@/lib/staff/displayName', () => ({
  getStaffDisplayNames: (_a: unknown, ids: string[]) => Promise.resolve(new Map(ids.map((i) => [i, 'Ravi']))),
}));

const settings = {
  is_singleton: true,
  grace_period_min: 15,
  late_marks_per_halfday: 3,
  ot_threshold_min: 0,
  ot_multiplier: 1,
  auto_break_min: 0,
  auto_break_after_min: 360,
  half_day_min_minutes: 240,
  absent_below_minutes: 120,
  max_session_hours: 14,
  location_retention_days: 365,
  max_leave_days_per_week: 1,
};

const { GET, POST, PATCH } = await import('@/app/api/owner/payroll/route');

const finalize = (extra: Row = {}) =>
  POST(
    new Request('http://t/api/owner/payroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ month: '2026-08', user_id: U, ...extra }),
    }),
  );
const getMonth = () => GET(new Request('http://t/api/owner/payroll?month=2026-08'));
const me = async (res: Response) => ((await res.json()).lines as Row[]).find((l) => l.user_id === U) as Row;

/** A 9-hour day on 3 Aug at ₹25,000 earns ₹926. Pool: ₹500 a month, ₹12,000 in it. */
function seed() {
  db = newDb();
  db.tables.attendance_settings = [settings];
  db.tables.profiles = [{ id: U, name: 'Ravi', role: 'staff' }];
  db.tables.staff_employment = [
    { id: 'emp-1', user_id: U, monthly_salary_inr: 25_000, contracted_hours_per_day: 9, shift_start_time: '10:00', shift_end_time: '19:00', weekly_off_dow: 0, effective_from: '2024-01-01', effective_to: null },
  ];
  db.tables.attendance_sessions = [
    { id: 's1', user_id: U, business_date: '2026-08-03', clock_in_at: '2026-08-03T04:30:00Z', clock_out_at: '2026-08-03T13:30:00Z', status: 'closed', source: 'punch', approved_at: null, flags: [] },
  ];
  db.tables.staff_pool_settings = [{ user_id: U, monthly_inr: 500, effective_from: '2024-01-01' }];
  db.tables.staff_pool_entries = [{ id: 'e1', user_id: U, amount_inr: 12_000, given_on: '2026-01-01', note: 'start', removed_at: null }];
}

beforeEach(seed);

const approvedReq = (over: Row = {}) =>
  seedRequest(db, { id: 'req-1', user_id: U, status: 'approved', amount_inr: 2000, decided_at: '2026-08-02T00:00:00Z', ...over });

describe('GET', () => {
  it('shows the pool per person, the waiting requests and the pool totals', async () => {
    seedRequest(db, { id: 'req-w', user_id: U, amount_inr: 2000 });
    const res = await getMonth();
    const body = await res.json();
    const l = (body.lines as Row[])[0];
    expect(l.pool).toMatchObject({ monthlyInr: 500, balanceInr: 12_000, closed: false });
    expect(body.poolReady).toBe(true);
    expect(body.poolBalancesInr).toBe(12_000);
    expect(body.poolRequests).toHaveLength(1);
    expect(body.poolRequests[0]).toMatchObject({ id: 'req-w', name: 'Ravi', balanceInr: 12_000, amountInr: 2000 });
  });

  it('previews an approved withdrawal in the draft net', async () => {
    approvedReq();
    const l = await me(await getMonth());
    expect(l.netBeforeDeductionsInr).toBe(926);
    expect(l.poolPaidInr).toBe(2000); // the draft previews it, like netPayInr
    expect((l.pool as Row).approvedUnpaidInr).toBe(2000);
    expect(l.netPayInr).toBe(926 + 2000);
  });
});

describe('finalize', () => {
  // The mock stores inserted lines as an array payload; read what was written.
  const written = () => (db.writes.find((w) => w.table === 'payroll_run_lines')?.payload as Row[])[0];

  it('adds the monthly amount by default and records the balance on the payslip', async () => {
    const res = await finalize();
    expect(res.status).toBe(200);
    const row = written();
    expect(row.pool_added_inr).toBe(500);
    expect(row.pool_paid_inr).toBeUndefined();
    expect(row.net_pay_inr).toBe(926);
    expect((row.detail as Row).pool_balance_after_inr).toBe(12_500);
  });

  it('pays the approved withdrawal as its own line, marks the request, and keeps the order of maths', async () => {
    approvedReq();
    db.tables.staff_advances = [{ id: 'a1', user_id: U, amount_inr: 4000, given_on: '2026-08-05', note: '', created_at: '2026-08-05T00:00:00Z', removed_at: null }];
    const res = await finalize();
    expect(res.status).toBe(200);
    const row = written();
    expect(row.pool_added_inr).toBe(500);
    expect(row.pool_paid_inr).toBe(2000);
    // earned 926 + pool 2,000 = 2,926; the advance settles last from what is left
    expect(row.advance_inr).toBe(2926);
    expect(row.net_pay_inr).toBe(0);
    expect((row.detail as Row).pool_request_ids).toEqual(['req-1']);
    expect((row.detail as Row).pool_balance_after_inr).toBe(10_500);
    const req = db.tables.staff_pool_requests[0];
    expect(req.paid_run_id).toBe('payroll_runs-1');
  });

  it('honours add: false', async () => {
    await finalize({ pool: { add: false } });
    expect(written().pool_added_inr).toBeUndefined();
    expect((written().detail as Row).pool_balance_after_inr).toBe(12_000);
  });

  it('full & final pays the whole balance after this month’s addition and the withdrawals', async () => {
    approvedReq();
    const res = await finalize({ pool: { add: true, ff: true } });
    expect(res.status).toBe(200);
    const row = written();
    expect(row.pool_added_inr).toBe(500);
    expect(row.pool_paid_inr).toBe(12_500); // 12,000 + 500, including the 2,000 withdrawal
    expect(row.pool_ff).toBe(true);
    expect(row.net_pay_inr).toBe(926 + 12_500);
    expect((row.detail as Row).pool_balance_after_inr).toBe(0);
  });

  it('refuses F&F on an already closed pool', async () => {
    db.tables.payroll_runs = [{ id: 'old', user_id: U, status: 'finalized', period_start: '2026-07-01', period_end: '2026-07-31' }];
    db.tables.payroll_run_lines = [{ run_id: 'old', user_id: U, pool_paid_inr: 12_000, pool_ff: true }];
    const res = await finalize({ pool: { ff: true } });
    expect(res.status).toBe(409);
    expect(db.writes.filter((w) => w.table === 'payroll_runs')).toEqual([]);
  });

  it('adds nothing to a closed pool', async () => {
    db.tables.payroll_runs = [{ id: 'old', user_id: U, status: 'finalized', period_start: '2026-07-01', period_end: '2026-07-31' }];
    db.tables.payroll_run_lines = [{ run_id: 'old', user_id: U, pool_paid_inr: 12_000, pool_ff: true }];
    expect((await finalize()).status).toBe(200);
    expect(written().pool_added_inr).toBeUndefined();
  });

  it('400s a malformed pool option', async () => {
    expect((await finalize({ pool: { add: 'yes' } })).status).toBe(400);
    expect((await finalize({ pool: [] })).status).toBe(400);
  });

  it('undoes the run if the requests cannot be marked paid', async () => {
    approvedReq();
    db.updateErrors.staff_pool_requests = { code: '57014', message: 'timeout' };
    const res = await finalize();
    expect(res.status).toBe(500);
    expect(db.writes.some((w) => w.op === 'delete' && w.table === 'payroll_runs')).toBe(true);
  });

  it('reversing makes the balance and the request revert (nothing is paid twice)', async () => {
    approvedReq();
    await finalize();
    // What the database now holds for the new run: a finalized run and its line.
    const runId = 'payroll_runs-1';
    db.tables.payroll_runs = [{ id: runId, user_id: U, status: 'finalized', period_start: '2026-08-01', period_end: '2026-08-31' }];
    db.tables.payroll_run_lines = [{ run_id: runId, user_id: U, pool_added_inr: 500, pool_paid_inr: 2000, pool_ff: false }];
    let l = await me(await getMonth());
    expect((l.pool as Row).balanceInr).toBe(10_500);
    expect((l.pool as Row).approvedUnpaidInr).toBe(0);

    await PATCH(
      new Request('http://t/api/owner/payroll', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ month: '2026-08', user_id: U, reason: 'mistake' }),
      }),
    );
    // The mock reversed the run row; the line and the request's paid_run_id stay as they were.
    db.tables.payroll_runs[0].status = 'reversed';
    l = await me(await getMonth());
    expect((l.pool as Row).balanceInr).toBe(12_000);
    expect((l.pool as Row).approvedUnpaidInr).toBe(2000);
    expect(l.finalized).toBe(false);
  });
});

describe('two finalizes racing', () => {
  const conflict = 'Another payroll for this person changed their pool at the same time. Refresh and try again.';
  const runDeleted = () => db.writes.some((w) => w.op === 'delete' && w.table === 'payroll_runs');

  it('rolls back with 409 when the marking updates fewer requests than expected, and does not re-mark one paid elsewhere', async () => {
    approvedReq();
    db.tables.payroll_runs = [{ id: 'other-run', user_id: U, status: 'finalized', period_start: '2026-09-01', period_end: '2026-09-30' }];
    // A second finalize pays the request between our read and our marking.
    db.hook = (op, table) => {
      if (op === 'update' && table === 'staff_pool_requests') db.tables.staff_pool_requests[0].paid_run_id = 'other-run';
    };
    const res = await finalize();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(conflict);
    expect(db.tables.staff_pool_requests[0].paid_run_id).toBe('other-run');
    expect(runDeleted()).toBe(true);
  });

  it('rolls back the second F&F when another finalized line already paid one out', async () => {
    db.hook = (op, table) => {
      if (op === 'insert' && table === 'payroll_run_lines') {
        (db.tables.payroll_runs ??= []).push({ id: 'racer', user_id: U, status: 'finalized', period_start: '2026-09-01', period_end: '2026-09-30' });
        (db.tables.payroll_run_lines ??= []).push({ run_id: 'racer', user_id: U, pool_paid_inr: 0, pool_ff: true });
      }
    };
    const res = await finalize({ pool: { ff: true } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(conflict);
    expect(runDeleted()).toBe(true);
  });

  it('still pays a request again after its earlier month was reversed', async () => {
    approvedReq({ paid_run_id: 'rev-run' });
    db.tables.payroll_runs = [{ id: 'rev-run', user_id: U, status: 'reversed', period_start: '2026-08-01', period_end: '2026-08-31' }];
    const res = await finalize();
    expect(res.status).toBe(200);
    expect(db.tables.staff_pool_requests[0].paid_run_id).toBe('payroll_runs-1');
    const row = (db.writes.find((w) => w.table === 'payroll_run_lines')?.payload as Row[])[0];
    expect(row.pool_paid_inr).toBe(2000);
    expect(runDeleted()).toBe(false);
  });
});

describe('before the SQL is applied', () => {
  const missingTables = () => {
    for (const t of ['staff_pool_settings', 'staff_pool_entries', 'staff_pool_requests']) {
      db.tableErrors[t] = { code: 'PGRST205', message: 'Could not find the table' };
    }
  };

  it('computes and finalizes with the pool treated as empty (missing tables)', async () => {
    missingTables();
    const res = await getMonth();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.poolReady).toBe(false);
    expect(body.lines[0].pool).toMatchObject({ balanceInr: 0, monthlyInr: 0 });
    expect(body.lines[0].netPayInr).toBe(926);

    expect((await finalize()).status).toBe(200);
    const row = (db.writes.find((w) => w.table === 'payroll_run_lines')?.payload as Row[])[0];
    expect(Object.keys(row).filter((k) => k.startsWith('pool_'))).toEqual([]);
    expect(row.detail).not.toHaveProperty('pool_balance_after_inr');
  });

  it('computes with the pool columns missing on payroll_run_lines', async () => {
    db.tableErrors.payroll_run_lines = { code: '42703', message: 'column payroll_run_lines.pool_added_inr does not exist' };
    // advances tolerate the same missing-column error, so payroll still loads
    const res = await getMonth();
    expect(res.status).toBe(200);
    expect((await res.json()).poolReady).toBe(false);
  });

  it('refuses a full & final tick rather than pretending it paid something', async () => {
    missingTables();
    expect((await finalize({ pool: { ff: true } })).status).toBe(409);
  });

  it('still fails loudly on an outage rather than reading it as an empty pool', async () => {
    db.tableErrors.staff_pool_requests = { code: 'PGRST002', message: 'schema cache' };
    expect((await getMonth()).status).toBe(500);
  });
});
