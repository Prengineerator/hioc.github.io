import { describe, expect, it } from 'vitest';
import {
  addCalendarMonths,
  approvedUnpaid,
  buildPoolView,
  canRemoveEntry,
  checkAskInput,
  isPoolClosed,
  monthlyAmountFor,
  poolAvailableInr,
  poolBalanceInr,
  poolFinalizeAmounts,
  withdrawalLimit,
  withdrawalLimitFor,
  type PoolFacts,
} from '@/lib/payroll/pool';
import { computePayrollLine, type PayrollDayInput } from '@/lib/payroll/compute';

// Staff Pool (docs/STAFF-POOL-SPEC.md): the pure balance, limit and finalize
// maths, and the six worked examples (salary ₹18,000, ₹500 a month).

const U = 'user-1';
const TODAY = '2026-12-09';

function facts(over: Partial<PoolFacts> = {}): PoolFacts {
  return {
    settings: [],
    entries: [],
    requests: [],
    lines: [],
    runs: [],
    employment: [{ user_id: U, effective_from: '2024-01-01', effective_to: null, monthly_salary_inr: 18_000 }],
    ...over,
  };
}

/** A finalized run + its line for month `m` (1..24 counted from 2024-01). */
function finalizedMonths(count: number, perMonth = 500) {
  const runs: PoolFacts['runs'] = [];
  const lines: PoolFacts['lines'] = [];
  for (let i = 0; i < count; i++) {
    const y = 2024 + Math.floor(i / 12);
    const m = (i % 12) + 1;
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    runs.push({ id: `run-${i}`, user_id: U, period_start: start, period_end: start });
    lines.push({ user_id: U, run_id: `run-${i}`, pool_added_inr: perMonth, pool_paid_inr: 0, pool_ff: false });
  }
  return { runs, lines };
}

describe('example 1 — building up', () => {
  it('six months at ₹500 is ₹3,000 and nothing can be withdrawn; two years is ₹12,000', () => {
    const six = facts(finalizedMonths(6));
    expect(poolBalanceInr(six, U)).toBe(3000);
    const l = withdrawalLimitFor(six, U, '2024-12-01');
    expect(l.allowed).toBe(false);
    expect(l.limitInr).toBe(0);
    expect(l.halfSalaryInr).toBe(9000);
    expect(poolBalanceInr(facts(finalizedMonths(24)), U)).toBe(12_000);
  });
});

describe('example 5 — the limits', () => {
  const lim = (available: number) =>
    withdrawalLimit({
      availableInr: available,
      monthlySalaryInr: 18_000,
      firstEmploymentFrom: '2024-01-01',
      lastApprovedOn: null,
      today: TODAY,
    });

  it('₹8,000 -> ₹0, ₹12,000 -> ₹3,000, ₹30,000 -> ₹15,000', () => {
    expect(lim(8000)).toMatchObject({ allowed: false, limitInr: 0, halfSalaryInr: 9000, availableInr: 8000 });
    expect(lim(12_000)).toMatchObject({ allowed: true, limitInr: 3000 });
    expect(lim(30_000)).toMatchObject({ allowed: true, limitInr: 15_000 });
  });

  it('rounds down to whole rupees and never goes below 0', () => {
    expect(lim(9001).limitInr).toBe(1);
    expect(lim(9999).limitInr).toBe(999);
    expect(lim(-50).limitInr).toBe(0);
  });

  it('refuses with no salary set up', () => {
    const r = withdrawalLimit({
      availableInr: 30_000,
      monthlySalaryInr: null,
      firstEmploymentFrom: null,
      lastApprovedOn: null,
      today: TODAY,
    });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/set up your salary/);
  });

  it('joined 1 September: the first request opens 1 March', () => {
    const r = withdrawalLimit({
      availableInr: 30_000,
      monthlySalaryInr: 18_000,
      firstEmploymentFrom: '2026-09-01',
      lastApprovedOn: null,
      today: '2026-12-09',
    });
    expect(r).toMatchObject({ allowed: false, limitInr: 0, opensOn: '2027-03-01' });
    expect(r.reason).toBe('Available after 6 months of work, from 1 March 2027.');
    // On the day itself it is open.
    expect(
      withdrawalLimit({
        availableInr: 30_000,
        monthlySalaryInr: 18_000,
        firstEmploymentFrom: '2026-09-01',
        lastApprovedOn: null,
        today: '2027-03-01',
      }).allowed,
    ).toBe(true);
  });

  it('approved on 10 December: the next request opens 10 June', () => {
    const r = withdrawalLimit({
      availableInr: 30_000,
      monthlySalaryInr: 18_000,
      firstEmploymentFrom: '2024-01-01',
      lastApprovedOn: '2026-12-10',
      today: '2027-01-15',
    });
    expect(r).toMatchObject({ allowed: false, opensOn: '2027-06-10' });
    expect(r.reason).toBe('You can ask from 10 June 2027 (6 months after your last withdrawal).');
    expect(
      withdrawalLimit({
        availableInr: 30_000,
        monthlySalaryInr: 18_000,
        firstEmploymentFrom: '2024-01-01',
        lastApprovedOn: '2026-12-10',
        today: '2027-06-10',
      }).allowed,
    ).toBe(true);
  });

  it('adds calendar months, holding the day to the month end', () => {
    expect(addCalendarMonths('2026-08-31', 6)).toBe('2027-02-28');
    expect(addCalendarMonths('2026-12-10', 6)).toBe('2027-06-10');
    expect(addCalendarMonths('2024-08-31', 6)).toBe('2025-02-28');
    expect(addCalendarMonths('2023-08-31', 6)).toBe('2024-02-29');
  });

  it('counts only approved requests for the gap, in IST (declined and withdrawn do not)', () => {
    const base = {
      user_id: U,
      amount_inr: 1000,
      emergency_type: 'medical',
      explanation: 'hospital bill',
      requested_at: '2026-11-01T00:00:00Z',
      decision_note: '',
      paid_run_id: null,
    };
    const f = facts({
      ...finalizedMonths(24),
      requests: [
        { ...base, id: 'r1', status: 'declined', decided_at: '2026-11-20T00:00:00Z' },
        { ...base, id: 'r2', status: 'withdrawn', decided_at: null },
        // 20:00 UTC on 9 Dec is 01:30 IST on 10 Dec
        { ...base, id: 'r3', status: 'approved', decided_at: '2026-12-09T20:00:00Z' },
      ],
    });
    const r = withdrawalLimitFor(f, U, '2026-12-20');
    expect(r.opensOn).toBe('2027-06-10');
  });
});

describe('example 2 — a withdrawal, example 6 — reversing', () => {
  const approved = {
    id: 'req-1',
    user_id: U,
    amount_inr: 2000,
    emergency_type: 'medical',
    explanation: 'hospital bill for my father',
    status: 'approved',
    requested_at: '2026-12-01T00:00:00Z',
    decided_at: '2026-12-02T00:00:00Z',
    decision_note: '',
  };

  it('limit ₹3,000 at ₹12,000; approved ₹2,000 takes the available down to ₹10,000', () => {
    const f = facts({ ...finalizedMonths(24), requests: [{ ...approved, paid_run_id: null }] });
    expect(poolBalanceInr(f, U)).toBe(12_000);
    expect(poolAvailableInr(f, U)).toBe(10_000);
    // Without the approved one, the limit is ₹3,000.
    expect(withdrawalLimitFor(facts(finalizedMonths(24)), U, TODAY).limitInr).toBe(3000);
  });

  it('December: net ₹20,000 with the ₹2,000, balance ₹10,500', () => {
    const base = facts({ ...finalizedMonths(24), requests: [{ ...approved, paid_run_id: null }] });
    const pending = approvedUnpaid(base, U);
    const amounts = poolFinalizeAmounts({
      monthlyInr: 500,
      closed: false,
      add: true,
      ff: false,
      balanceInr: poolBalanceInr(base, U),
      pending,
    });
    expect(amounts).toMatchObject({ ok: true, addedInr: 500, paidInr: 2000, balanceAfterInr: 10_500, requestIds: ['req-1'] });
    if (!amounts.ok) throw new Error('unreachable');
    expect(netFor({ earned: 18_000, poolPaid: amounts.paidInr, advance: 0 })).toBe(20_000);
  });

  it('reversing December restores ₹12,000 and the request is approved, not yet paid', () => {
    const jan = finalizedMonths(24);
    const dec = { id: 'run-dec', user_id: U, period_start: '2026-12-01', period_end: '2026-12-31' };
    const decLine = { user_id: U, run_id: 'run-dec', pool_added_inr: 500, pool_paid_inr: 2000, pool_ff: false };
    const paid = { ...approved, paid_run_id: 'run-dec' };

    // December finalized: ₹12,000 + ₹500 − ₹2,000 = ₹10,500, request paid.
    const finalized = facts({ runs: [...jan.runs, dec], lines: [...jan.lines, decLine], requests: [paid] });
    expect(poolBalanceInr(finalized, U)).toBe(10_500);
    expect(approvedUnpaid(finalized, U)).toEqual([]);
    expect(buildPoolView(finalized, U, '2026-12-01', TODAY).requests[0]).toMatchObject({
      paid: true,
      paidWith: '2026-12-01',
    });

    // Reversed: the run is no longer finalized; paid_run_id still points at it.
    const reversed = facts({ runs: jan.runs, lines: [...jan.lines, decLine], requests: [paid] });
    expect(poolBalanceInr(reversed, U)).toBe(12_000);
    expect(approvedUnpaid(reversed, U).map((r) => r.id)).toEqual(['req-1']);
    expect(poolAvailableInr(reversed, U)).toBe(10_000);
    expect(buildPoolView(reversed, U, '2026-12-01', TODAY).requests[0]).toMatchObject({ paid: false, paidWith: null });
  });
});

describe('example 4 — full & final', () => {
  it('pays ₹10,500 + ₹500 = ₹11,000 and net is ₹23,000, closing the pool', () => {
    const amounts = poolFinalizeAmounts({
      monthlyInr: 500,
      closed: false,
      add: true,
      ff: true,
      balanceInr: 10_500,
      pending: [],
    });
    expect(amounts).toMatchObject({ ok: true, addedInr: 500, paidInr: 11_000, ff: true, balanceAfterInr: 0 });
    expect(netFor({ earned: 12_000, poolPaid: 11_000, advance: 0 })).toBe(23_000);

    const f = facts({
      runs: [{ id: 'r', user_id: U, period_start: '2027-01-01', period_end: '2027-01-31' }, ...finalizedMonths(1).runs],
      lines: [{ user_id: U, run_id: 'r', pool_added_inr: 500, pool_paid_inr: 11_000, pool_ff: true }],
      entries: [{ id: 'e', user_id: U, amount_inr: 10_500, given_on: '2026-12-01', note: 'start' }],
    });
    expect(isPoolClosed(f, U)).toBe(true);
    expect(poolBalanceInr(f, U)).toBe(0);
  });

  it('pays approved withdrawals as part of the total, not on top of it', () => {
    const r = poolFinalizeAmounts({
      monthlyInr: 500,
      closed: false,
      add: true,
      ff: true,
      balanceInr: 10_500,
      pending: [{ id: 'a', amount_inr: 2000 }],
    });
    expect(r).toMatchObject({ ok: true, paidInr: 11_000, balanceAfterInr: 0 });
  });

  it('refuses F&F twice, adds nothing to a closed pool, and skips the add when unticked', () => {
    expect(poolFinalizeAmounts({ monthlyInr: 500, closed: true, add: true, ff: true, balanceInr: 0, pending: [] })).toMatchObject({
      ok: false,
    });
    expect(poolFinalizeAmounts({ monthlyInr: 500, closed: true, add: true, ff: false, balanceInr: 0, pending: [] })).toMatchObject({
      ok: true,
      addedInr: 0,
    });
    expect(poolFinalizeAmounts({ monthlyInr: 500, closed: false, add: false, ff: false, balanceInr: 100, pending: [] })).toMatchObject({
      ok: true,
      addedInr: 0,
      balanceAfterInr: 100,
    });
  });

  it('refuses to pay an approved withdrawal the balance can no longer cover', () => {
    expect(
      poolFinalizeAmounts({
        monthlyInr: 500,
        closed: false,
        add: false,
        ff: false,
        balanceInr: 1000,
        pending: [{ id: 'a', amount_inr: 2000 }],
      }).ok,
    ).toBe(false);
  });
});

describe('monthly amount and one-offs', () => {
  it('uses the latest effective_from on or before the month, 0 when none', () => {
    const f = facts({
      settings: [
        { user_id: U, monthly_inr: 500, effective_from: '2026-01-01' },
        { user_id: U, monthly_inr: 800, effective_from: '2026-10-01' },
        { user_id: 'other', monthly_inr: 999, effective_from: '2026-01-01' },
      ],
    });
    expect(monthlyAmountFor(f, U, '2025-12-01')).toBe(0);
    expect(monthlyAmountFor(f, U, '2026-09-01')).toBe(500);
    expect(monthlyAmountFor(f, U, '2026-10-01')).toBe(800);
    expect(monthlyAmountFor(f, U, '2027-02-01')).toBe(800);
  });

  it('counts live one-off entries, ignoring removed ones, and guards removal', () => {
    const f = facts({
      entries: [
        { id: 'e1', user_id: U, amount_inr: 5000, given_on: '2026-01-01', note: 'start' },
        { id: 'e2', user_id: U, amount_inr: 700, given_on: '2026-01-02', note: 'gone', removed_at: '2026-01-03T00:00:00Z' },
      ],
      requests: [
        {
          id: 'r',
          user_id: U,
          amount_inr: 3000,
          emergency_type: 'other',
          explanation: 'something urgent',
          status: 'approved',
          requested_at: '2026-01-01T00:00:00Z',
          decided_at: '2026-01-02T00:00:00Z',
          decision_note: '',
          paid_run_id: null,
        },
      ],
    });
    expect(poolBalanceInr(f, U)).toBe(5000);
    expect(canRemoveEntry(f, U, 5000)).toBe(false); // would leave 0 < 3000 approved
    expect(canRemoveEntry({ ...f, requests: [] }, U, 5000)).toBe(true);
  });
});

describe('ask input', () => {
  const ok = { amount_inr: 2000, emergency_type: 'medical', explanation: '  Hospital bill for my father.  ' };
  it('accepts and trims', () => {
    expect(checkAskInput(ok)).toEqual({
      ok: true,
      value: { amountInr: 2000, emergencyType: 'medical', explanation: 'Hospital bill for my father.' },
    });
  });
  it.each([
    [{ ...ok, amount_inr: 0 }],
    [{ ...ok, amount_inr: 1.5 }],
    [{ ...ok, amount_inr: '2000' }],
    [{ ...ok, amount_inr: 100_001 }],
    [{ ...ok, emergency_type: 'holiday' }],
    [{ ...ok, explanation: 'too short' }],
    [{ ...ok, explanation: 'x'.repeat(301) }],
    [{ ...ok, explanation: ' '.repeat(40) }],
  ])('rejects %j', (body) => {
    expect(checkAskInput(body as Record<string, unknown>).ok).toBe(false);
  });
});

// ── pay maths (compute.ts) ──────────────────────────────────────────────────

/** Net for a month earning `earned` exactly, via the real salary engine. */
function netFor(p: { earned: number; poolPaid: number; advance: number }): number {
  // A salary-only month: perfect attendance nets exactly the monthly salary.
  const days: PayrollDayInput[] = [];
  for (let d = 1; d <= 31; d++) {
    const date = `2026-08-${String(d).padStart(2, '0')}`;
    days.push({
      date,
      status: d <= 27 ? 'present' : 'weekly_off',
      workedMinutes: d <= 27 ? 540 : 0,
      otMinutes: 0,
      isLate: false,
      employmentKey: 'emp',
      monthlySalaryInr: p.earned,
      contractedHoursPerDay: 9,
    });
  }
  return computePayrollLine({
    days,
    rules: { otMultiplier: 1, lateMarksPerHalfday: 3 },
    poolPaidInr: p.poolPaid,
    advanceOutstandingInr: p.advance,
  }).netPayInr;
}

describe('pool in net pay', () => {
  it('example 3: earned ₹18,000 + pool ₹2,000 − advance ₹4,000 = ₹16,000', () => {
    expect(netFor({ earned: 18_000, poolPaid: 2000, advance: 4000 })).toBe(16_000);
  });
  it('leaves net pay unchanged when no pool is paid', () => {
    expect(netFor({ earned: 18_000, poolPaid: 0, advance: 0 })).toBe(18_000);
    expect(netFor({ earned: 18_000, poolPaid: 0, advance: 4000 })).toBe(14_000);
  });
  it('the advance settles last, from what is left, and never takes net below 0', () => {
    expect(netFor({ earned: 1000, poolPaid: 2000, advance: 9000 })).toBe(0);
  });
});
