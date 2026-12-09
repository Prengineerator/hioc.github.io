// Staff Pool (docs/STAFF-POOL-SPEC.md) — the one place the pool's balance, the
// withdrawal limit and the finalize maths are worked out.
//
// Pure. Reads nothing and calls nothing, so every rule is provable in a test.
// The balance is NEVER stored; it is worked out from the facts below:
//
//   balance = Σ pool_added_inr on finalized (not reversed) run lines
//           + Σ live (not removed) one-off entries
//           − Σ pool_paid_inr on finalized run lines
//
// A request is PAID exactly when paid_run_id points at a finalized run, so
// reversing a month makes its withdrawal "approved, not yet paid" again with no
// extra code (the same idea as lib/payroll/advances.ts).

import { istDateIso } from '@/lib/api/date';

export const POOL_MAX_MONTHLY_INR = 10_000;
export const POOL_MAX_AMOUNT_INR = 100_000;
export const POOL_EMERGENCY_TYPES = ['medical', 'family', 'accident', 'other'] as const;
export type PoolEmergencyType = (typeof POOL_EMERGENCY_TYPES)[number];

export const POOL_EMERGENCY_LABELS: Record<PoolEmergencyType, string> = {
  medical: 'Medical or hospital',
  family: 'Death or serious illness in the family',
  accident: 'Accident, fire or flood',
  other: 'Other emergency',
};

/** Months of service, and months between two approved withdrawals. */
export const POOL_WAIT_MONTHS = 6;

export interface PoolSettingFact {
  user_id: string;
  monthly_inr: number;
  /** First day of a month, YYYY-MM-DD. */
  effective_from: string;
}

export interface PoolEntryFact {
  id: string;
  user_id: string;
  amount_inr: number;
  given_on: string;
  note: string;
  removed_at?: string | null;
}

export interface PoolRequestFact {
  id: string;
  user_id: string;
  amount_inr: number;
  emergency_type: string;
  explanation: string;
  status: string;
  requested_at: string;
  decided_at: string | null;
  decision_note: string;
  paid_run_id: string | null;
}

export interface PoolLineFact {
  user_id: string;
  run_id: string;
  pool_added_inr?: number | null;
  pool_paid_inr?: number | null;
  pool_ff?: boolean | null;
}

/** A FINALIZED payroll run (the loader asks for finalized ones only). */
export interface PoolRunFact {
  id: string;
  user_id: string | null;
  period_start: string;
  period_end: string;
}

export interface PoolEmploymentFact {
  user_id: string;
  effective_from: string;
  effective_to: string | null;
  monthly_salary_inr: number;
}

export interface PoolFacts {
  settings: PoolSettingFact[];
  entries: PoolEntryFact[];
  requests: PoolRequestFact[];
  lines: PoolLineFact[];
  /** Finalized runs only. A line whose run is not here (reversed) counts for nothing. */
  runs: PoolRunFact[];
  employment: PoolEmploymentFact[];
}

export const EMPTY_POOL_FACTS: PoolFacts = {
  settings: [],
  entries: [],
  requests: [],
  lines: [],
  runs: [],
  employment: [],
};

// ── Dates ────────────────────────────────────────────────────────────────────

function daysIn(y: number, m1: number): number {
  return new Date(Date.UTC(y, m1, 0)).getUTCDate();
}

/** '2026-08-31' + 6 months = '2027-02-28' (the day is held to the month's end). */
export function addCalendarMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const idx = y * 12 + (m - 1) + months;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  const nd = Math.min(d, daysIn(ny, nm));
  return `${ny}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

/** '2027-03-14' -> '14 March 2027'. */
export function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

// ── Balance ──────────────────────────────────────────────────────────────────

/** The monthly amount in force for a month: latest effective_from on or before its first day. */
export function monthlyAmountFor(facts: PoolFacts, userId: string, monthStart: string): number {
  let best: PoolSettingFact | null = null;
  for (const s of facts.settings) {
    if (s.user_id !== userId || s.effective_from > monthStart) continue;
    if (!best || s.effective_from > best.effective_from) best = s;
  }
  return best ? best.monthly_inr : 0;
}

export function finalizedRunIds(facts: PoolFacts): Set<string> {
  return new Set(facts.runs.map((r) => r.id));
}

function liveLines(facts: PoolFacts, userId: string): PoolLineFact[] {
  const ids = finalizedRunIds(facts);
  return facts.lines.filter((l) => l.user_id === userId && ids.has(l.run_id));
}

/** Closed = a finalized run line of theirs paid the F&F payout. Reversing it reopens the pool. */
export function isPoolClosed(facts: PoolFacts, userId: string): boolean {
  return liveLines(facts, userId).some((l) => l.pool_ff === true);
}

export function poolBalanceInr(facts: PoolFacts, userId: string): number {
  let added = 0;
  let paid = 0;
  for (const l of liveLines(facts, userId)) {
    added += l.pool_added_inr ?? 0;
    paid += l.pool_paid_inr ?? 0;
  }
  let oneOff = 0;
  for (const e of facts.entries) {
    if (e.user_id === userId && !e.removed_at) oneOff += e.amount_inr;
  }
  return added + oneOff - paid;
}

/** Approved with no finalized run behind it: paid_run_id null, or pointing at a reversed run. */
export function approvedUnpaid(facts: PoolFacts, userId: string, excludeRequestId?: string): PoolRequestFact[] {
  const ids = finalizedRunIds(facts);
  return facts.requests.filter(
    (r) =>
      r.user_id === userId &&
      r.status === 'approved' &&
      r.id !== excludeRequestId &&
      !(r.paid_run_id && ids.has(r.paid_run_id)),
  );
}

export function approvedUnpaidInr(facts: PoolFacts, userId: string, excludeRequestId?: string): number {
  return approvedUnpaid(facts, userId, excludeRequestId).reduce((s, r) => s + r.amount_inr, 0);
}

/** What is left to ask for: the balance minus what is already approved and waiting to be paid. */
export function poolAvailableInr(facts: PoolFacts, userId: string, excludeRequestId?: string): number {
  return poolBalanceInr(facts, userId) - approvedUnpaidInr(facts, userId, excludeRequestId);
}

// ── Withdrawal limit ─────────────────────────────────────────────────────────

export interface WithdrawalLimit {
  allowed: boolean;
  /** Most that can be asked for now, whole rupees. 0 whenever not allowed. */
  limitInr: number;
  reason?: string;
  /** IST date a refusal for service or the 6-month gap lifts, YYYY-MM-DD. */
  opensOn?: string;
  /** Half a month's salary: the part that always stays in the pool. */
  halfSalaryInr: number;
  availableInr: number;
}

/**
 * The server-side withdrawal rule, used by BOTH the staff ask route and the
 * owner approve route:
 *
 *   limit = max(0, min(floor(available / 2), available − halfSalary))
 *
 * plus 6 months of service (from the first employment date) and 6 months since
 * the last APPROVED withdrawal was decided. Declined and withdrawn requests do
 * not count.
 */
export function withdrawalLimit(params: {
  availableInr: number;
  /** Monthly salary in effect today; null when no employment row covers today. */
  monthlySalaryInr: number | null;
  /** The person's first-ever employment effective_from, YYYY-MM-DD; null if none. */
  firstEmploymentFrom: string | null;
  /** IST date the latest approved request was decided; null if never. */
  lastApprovedOn: string | null;
  /** Today, IST, YYYY-MM-DD. */
  today: string;
}): WithdrawalLimit {
  const { availableInr, monthlySalaryInr, firstEmploymentFrom, lastApprovedOn, today } = params;
  const halfSalaryInr = monthlySalaryInr === null ? 0 : Math.floor(monthlySalaryInr / 2);
  const base = { halfSalaryInr, availableInr };

  if (monthlySalaryInr === null || !firstEmploymentFrom) {
    return { ...base, allowed: false, limitInr: 0, reason: 'Ask the owner to set up your salary first.' };
  }
  const serviceOpens = addCalendarMonths(firstEmploymentFrom, POOL_WAIT_MONTHS);
  if (serviceOpens > today) {
    return {
      ...base,
      allowed: false,
      limitInr: 0,
      opensOn: serviceOpens,
      reason: `Available after ${POOL_WAIT_MONTHS} months of work, from ${longDate(serviceOpens)}.`,
    };
  }
  if (lastApprovedOn) {
    const gapOpens = addCalendarMonths(lastApprovedOn, POOL_WAIT_MONTHS);
    if (gapOpens > today) {
      return {
        ...base,
        allowed: false,
        limitInr: 0,
        opensOn: gapOpens,
        reason: `You can ask from ${longDate(gapOpens)} (${POOL_WAIT_MONTHS} months after your last withdrawal).`,
      };
    }
  }
  const limitInr = Math.max(0, Math.min(Math.floor(availableInr / 2), availableInr - halfSalaryInr));
  if (limitInr < 1) {
    return {
      ...base,
      allowed: false,
      limitInr: 0,
      reason:
        availableInr - halfSalaryInr <= 0
          ? `Nothing can be withdrawn yet. ${inr(halfSalaryInr)} (half a month's salary) always stays in the pool.`
          : 'Your balance is too low to withdraw from.',
    };
  }
  return { ...base, allowed: true, limitInr };
}

/** Salary in effect on a date from the person's employment rows (null if none covers it). */
export function salaryOnDate(rows: PoolEmploymentFact[], userId: string, date: string): number | null {
  const hit = rows
    .filter(
      (r) =>
        r.user_id === userId && r.effective_from <= date && (r.effective_to === null || r.effective_to > date),
    )
    .sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))[0];
  return hit ? hit.monthly_salary_inr : null;
}

export function firstEmploymentFrom(rows: PoolEmploymentFact[], userId: string): string | null {
  let first: string | null = null;
  for (const r of rows) {
    if (r.user_id === userId && (first === null || r.effective_from < first)) first = r.effective_from;
  }
  return first;
}

/** Latest decided_at (as an IST date) among the person's approved requests. */
export function lastApprovedOn(facts: PoolFacts, userId: string): string | null {
  let latest: string | null = null;
  for (const r of facts.requests) {
    if (r.user_id !== userId || r.status !== 'approved' || !r.decided_at) continue;
    const t = Date.parse(r.decided_at);
    if (Number.isNaN(t)) continue;
    const day = istDateIso(new Date(t));
    if (latest === null || day > latest) latest = day;
  }
  return latest;
}

/**
 * The limit for one person from the facts. At approve time pass the request's
 * own id as `excludeRequestId` so it is not counted against itself.
 */
export function withdrawalLimitFor(
  facts: PoolFacts,
  userId: string,
  today: string,
  excludeRequestId?: string,
): WithdrawalLimit {
  return withdrawalLimit({
    availableInr: poolAvailableInr(facts, userId, excludeRequestId),
    monthlySalaryInr: salaryOnDate(facts.employment, userId, today),
    firstEmploymentFrom: firstEmploymentFrom(facts.employment, userId),
    lastApprovedOn: lastApprovedOn(facts, userId),
    today,
  });
}

// ── Finalize ─────────────────────────────────────────────────────────────────

export type PoolFinalize =
  | {
      ok: true;
      addedInr: number;
      paidInr: number;
      ff: boolean;
      /** Balance once this month is finalized. */
      balanceAfterInr: number;
      /** The approved requests this month pays. */
      requestIds: string[];
    }
  | { ok: false; error: string };

/**
 * What finalizing a month does to the pool.
 *   added = (add and not closed) ? monthly : 0
 *   paid  = every approved-and-unpaid request + (ff ? what is left after those : 0)
 */
export function poolFinalizeAmounts(params: {
  monthlyInr: number;
  closed: boolean;
  add: boolean;
  ff: boolean;
  balanceInr: number;
  pending: { id: string; amount_inr: number }[];
}): PoolFinalize {
  const { monthlyInr, closed, add, ff, balanceInr, pending } = params;
  if (ff && closed) {
    return { ok: false, error: "This person's pool is already paid out and closed. Reverse that month first." };
  }
  const addedInr = add && !closed ? monthlyInr : 0;
  const pendingInr = pending.reduce((s, r) => s + r.amount_inr, 0);
  const afterWithdrawals = balanceInr + addedInr - pendingInr;
  if (afterWithdrawals < 0) {
    return {
      ok: false,
      error: 'The pool balance is too low to pay the approved withdrawal. Check their pool before finalizing.',
    };
  }
  const paidInr = pendingInr + (ff ? afterWithdrawals : 0);
  return {
    ok: true,
    addedInr,
    paidInr,
    ff,
    balanceAfterInr: balanceInr + addedInr - paidInr,
    requestIds: pending.map((r) => r.id),
  };
}

// ── Views (what the screens show) ────────────────────────────────────────────

export interface PoolHistoryItem {
  kind: 'monthly' | 'oneoff' | 'withdrawal' | 'ff';
  /** YYYY-MM-DD: the month's first day for payroll items, the given date for a one-off. */
  date: string;
  amountInr: number;
  note?: string;
  /** One-off entries only. */
  entryId?: string;
  /** One-off entries only: can the owner remove it right now. */
  removable?: boolean;
}

export interface PoolRequestView {
  id: string;
  amountInr: number;
  emergencyType: string;
  explanation: string;
  status: string;
  requestedAt: string;
  decidedAt: string | null;
  decisionNote: string;
  /** Approved and paid with a finalized month. */
  paid: boolean;
  /** First day of the month that paid it, when paid. */
  paidWith: string | null;
}

export interface PoolView {
  monthlyInr: number;
  balanceInr: number;
  approvedUnpaidInr: number;
  availableInr: number;
  closed: boolean;
  limit: WithdrawalLimit;
  history: PoolHistoryItem[];
  requests: PoolRequestView[];
}

/** Can a one-off be removed: pool open, and the balance still covers what is approved. */
export function canRemoveEntry(facts: PoolFacts, userId: string, amountInr: number): boolean {
  if (isPoolClosed(facts, userId)) return false;
  return poolBalanceInr(facts, userId) - amountInr >= approvedUnpaidInr(facts, userId);
}

export function buildPoolView(facts: PoolFacts, userId: string, monthStart: string, today: string): PoolView {
  const runById = new Map(facts.runs.map((r) => [r.id, r]));
  const history: PoolHistoryItem[] = [];
  for (const l of liveLines(facts, userId)) {
    const date = runById.get(l.run_id)?.period_start ?? '';
    if ((l.pool_added_inr ?? 0) > 0) history.push({ kind: 'monthly', date, amountInr: l.pool_added_inr ?? 0 });
    if ((l.pool_paid_inr ?? 0) > 0) {
      history.push({ kind: l.pool_ff ? 'ff' : 'withdrawal', date, amountInr: l.pool_paid_inr ?? 0 });
    }
  }
  for (const e of facts.entries) {
    if (e.user_id !== userId || e.removed_at) continue;
    history.push({
      kind: 'oneoff',
      date: e.given_on,
      amountInr: e.amount_inr,
      note: e.note,
      entryId: e.id,
      removable: canRemoveEntry(facts, userId, e.amount_inr),
    });
  }
  history.sort((a, b) => b.date.localeCompare(a.date));

  const ids = finalizedRunIds(facts);
  const requests = facts.requests
    .filter((r) => r.user_id === userId)
    .map((r): PoolRequestView => {
      const paid = r.status === 'approved' && !!r.paid_run_id && ids.has(r.paid_run_id);
      return {
        id: r.id,
        amountInr: r.amount_inr,
        emergencyType: r.emergency_type,
        explanation: r.explanation,
        status: r.status,
        requestedAt: r.requested_at,
        decidedAt: r.decided_at,
        decisionNote: r.decision_note,
        paid,
        paidWith: paid ? (runById.get(r.paid_run_id as string)?.period_start ?? null) : null,
      };
    })
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));

  const balanceInr = poolBalanceInr(facts, userId);
  const pendingInr = approvedUnpaidInr(facts, userId);
  return {
    monthlyInr: monthlyAmountFor(facts, userId, monthStart),
    balanceInr,
    approvedUnpaidInr: pendingInr,
    availableInr: balanceInr - pendingInr,
    closed: isPoolClosed(facts, userId),
    limit: withdrawalLimitFor(facts, userId, today),
    history,
    requests,
  };
}

// ── Input checks (shared by the staff and owner routes) ─────────────────────

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export function checkAskInput(body: Record<string, unknown>): Checked<{
  amountInr: number;
  emergencyType: PoolEmergencyType;
  explanation: string;
}> {
  const amount = body.amount_inr;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > POOL_MAX_AMOUNT_INR) {
    return { ok: false, error: 'Enter the amount in whole rupees.' };
  }
  const type = body.emergency_type;
  if (typeof type !== 'string' || !(POOL_EMERGENCY_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: 'Pick the kind of emergency.' };
  }
  const explanation = typeof body.explanation === 'string' ? body.explanation.trim() : '';
  if (explanation.length < 10 || explanation.length > 300) {
    return { ok: false, error: 'Explain in 10 to 300 characters what the emergency is.' };
  }
  return { ok: true, value: { amountInr: amount, emergencyType: type as PoolEmergencyType, explanation } };
}
