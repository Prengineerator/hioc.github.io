'use client';

// Staff Pool (docs/STAFF-POOL-SPEC.md), the owner's side of the Payroll page:
// the banner of waiting withdrawal requests, and the Pool box inside a person's
// row (monthly amount, balance, history, one-off amounts). Every action goes to
// /api/owner/payroll/pool, which checks the owner and the limits again.

import { useState } from 'react';
import { istDateIso } from '@/lib/api/date';
import { POOL_EMERGENCY_LABELS, type PoolEmergencyType, type PoolView, type WithdrawalLimit } from '@/lib/payroll/pool';

export interface PoolRequestRow {
  id: string;
  user_id: string;
  name: string;
  amountInr: number;
  emergencyType: string;
  explanation: string;
  requestedAt: string;
  balanceInr: number;
  limit: WithdrawalLimit;
  closed: boolean;
}

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

function dateLabel(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return month;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function askedOn(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : dateLabel(new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10));
}

async function poolCall(payload: Record<string, unknown>): Promise<string | null> {
  try {
    const res = await fetch('/api/owner/payroll/pool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return (await res.json().catch(() => ({}))).error ?? 'Could not save.';
    return null;
  } catch {
    return 'Could not save.';
  }
}

/** "limit ₹3,000: ₹9,000 must stay in the pool", or why they cannot be paid now. */
function limitText(limit: WithdrawalLimit): string {
  if (limit.allowed) {
    return `limit ${rupees(limit.limitInr)}: ${rupees(limit.halfSalaryInr)} must stay in the pool`;
  }
  return limit.reason ?? 'cannot be approved right now';
}

export function PoolRequestsBanner({
  requests,
  onChanged,
}: {
  requests: PoolRequestRow[];
  onChanged: () => void;
}) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (requests.length === 0) return null;

  async function decide(r: PoolRequestRow, action: 'approve' | 'decline') {
    setBusy(r.id);
    setErrors((p) => ({ ...p, [r.id]: '' }));
    const err = await poolCall({ action, id: r.id, note: notes[r.id] ?? '' });
    setBusy(null);
    if (err) {
      setErrors((p) => ({ ...p, [r.id]: err }));
      return;
    }
    onChanged();
  }

  return (
    <div className="mt-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <p className="font-bold">
        {requests.length} pool withdrawal {requests.length === 1 ? 'request' : 'requests'} waiting
      </p>
      <ul className="mt-2 space-y-3">
        {requests.map((r) => (
          <li key={r.id} className="rounded-md bg-white p-3 text-charcoal">
            <p>
              <strong>{r.name}</strong> asks for <strong>{rupees(r.amountInr)}</strong> ·{' '}
              {POOL_EMERGENCY_LABELS[r.emergencyType as PoolEmergencyType] ?? r.emergencyType} ·{' '}
              {askedOn(r.requestedAt)}
            </p>
            <p className="mt-1 break-words text-muted">&ldquo;{r.explanation}&rdquo;</p>
            <p className="mt-1 text-xs text-muted">
              Balance {rupees(r.balanceInr)} · {r.closed ? 'pool is closed' : limitText(r.limit)}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                type="text"
                maxLength={200}
                placeholder="Note (optional)"
                value={notes[r.id] ?? ''}
                onChange={(e) => setNotes((p) => ({ ...p, [r.id]: e.target.value }))}
                className="min-w-[8rem] flex-1 rounded-md border border-[#ddd] px-2 py-1.5 text-sm"
              />
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(r, 'approve')}
                className="rounded-md bg-tan-dark px-3 py-1.5 text-sm font-bold text-cream disabled:opacity-50"
              >
                Approve
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(r, 'decline')}
                className="rounded-md border border-red-700 px-3 py-1.5 text-sm font-bold text-red-700 disabled:opacity-50"
              >
                Decline
              </button>
            </div>
            {errors[r.id] ? <p className="mt-2 text-sm text-red-700">{errors[r.id]}</p> : null}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs">
        An approved amount is paid with the next month you finalize for that person.
      </p>
    </div>
  );
}

function historyText(h: PoolView['history'][number]): string {
  if (h.kind === 'monthly') return `Monthly amount, ${monthName(h.date.slice(0, 7))}`;
  if (h.kind === 'oneoff') return `One-off${h.note ? `: ${h.note}` : ''}`;
  if (h.kind === 'ff') return `Full & final payout, ${monthName(h.date.slice(0, 7))}`;
  return `Withdrawal paid with ${monthName(h.date.slice(0, 7))}`;
}

export function PoolBox({
  userId,
  month,
  pool,
  ready,
  onChanged,
}: {
  userId: string;
  month: string;
  pool: PoolView;
  ready: boolean;
  onChanged: () => void;
}) {
  const today = istDateIso();
  const [editing, setEditing] = useState(false);
  const [monthly, setMonthly] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function run(payload: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setErr('');
    const e = await poolCall(payload);
    setBusy(false);
    if (e) {
      setErr(e);
      return false;
    }
    onChanged();
    return true;
  }

  async function saveMonthly() {
    const n = Number(monthly);
    if (!Number.isInteger(n) || n < 0 || n > 10000) {
      setErr('Enter whole rupees from 0 to 10,000.');
      return;
    }
    if (await run({ action: 'set_monthly', user_id: userId, month, monthly_inr: n })) setEditing(false);
  }

  async function addOneOff() {
    const n = Number(amount);
    if (!Number.isInteger(n) || n < 1) {
      setErr('Enter the amount in whole rupees.');
      return;
    }
    if (await run({ action: 'add_entry', user_id: userId, amount_inr: n, given_on: date, note })) {
      setAmount('');
      setNote('');
    }
  }

  return (
    <div className="mt-4 rounded-md border border-line bg-white p-3">
      <h3 className="text-sm font-bold text-charcoal">Pool</h3>
      {!ready ? (
        <p className="mt-1 text-xs text-amber-800">
          The pool tables are not set up yet. Run supabase/2026-12-staff-pool.sql on Hioc India first.
        </p>
      ) : null}

      <p className="mt-2 text-sm text-charcoal">
        Monthly amount <strong>{rupees(pool.monthlyInr)}</strong> (from {monthName(month)}){' '}
        <button
          type="button"
          disabled={busy || !ready}
          onClick={() => {
            setMonthly(String(pool.monthlyInr));
            setEditing((v) => !v);
          }}
          className="ml-1 rounded-md border border-charcoal px-2 py-0.5 text-xs font-bold text-charcoal disabled:opacity-40"
        >
          Change
        </button>
      </p>
      {editing ? (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="text-xs text-muted">
            Monthly amount ₹, from {monthName(month)}
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={10000}
              step={1}
              value={monthly}
              onChange={(e) => setMonthly(e.target.value)}
              className="mt-0.5 block w-28 rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
            />
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => void saveMonthly()}
            className="rounded-md bg-tan-dark px-4 py-1.5 text-sm font-bold text-cream disabled:opacity-50"
          >
            Save
          </button>
          <p className="basis-full text-xs text-muted">₹0 means not in the pool. Pay does not go down.</p>
        </div>
      ) : null}

      <p className="mt-2 text-sm text-charcoal">
        Balance <strong>{rupees(pool.balanceInr)}</strong>
        {pool.approvedUnpaidInr > 0 ? ` · ${rupees(pool.approvedUnpaidInr)} approved, not yet paid` : ''}
        {pool.closed ? ' · closed (full & final paid)' : ` · can be withdrawn now: ${rupees(pool.limit.limitInr)}`}
      </p>
      {!pool.closed && !pool.limit.allowed && pool.limit.reason ? (
        <p className="text-xs text-muted">{pool.limit.reason}</p>
      ) : null}

      <h4 className="mt-3 text-xs font-bold uppercase tracking-[0.1em] text-muted">History</h4>
      {pool.history.length === 0 ? (
        <p className="mt-1 text-sm text-muted">Nothing yet.</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {pool.history.map((h, i) => {
            const out = h.kind === 'withdrawal' || h.kind === 'ff';
            return (
              <li
                key={`${h.kind}-${h.date}-${h.entryId ?? i}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-charcoal"
              >
                <span className="w-24 shrink-0 text-muted">{dateLabel(h.date)}</span>
                <span className="min-w-0 flex-1 break-words">{historyText(h)}</span>
                <strong className={out ? 'text-red-700' : ''}>
                  {out ? '−' : '+'}
                  {rupees(h.amountInr)}
                </strong>
                {h.kind === 'oneoff' && h.entryId ? (
                  <button
                    type="button"
                    disabled={busy || !h.removable}
                    title={h.removable ? undefined : 'The pool is closed, or removing it would leave less than is approved to pay.'}
                    onClick={() => void run({ action: 'remove_entry', id: h.entryId })}
                    className="rounded-md border border-red-700 px-2 py-0.5 text-xs font-bold text-red-700 disabled:opacity-40"
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {!pool.closed ? (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="text-xs text-muted">
            One-off amount ₹
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={100000}
              step={1}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="mt-0.5 block w-28 rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
            />
          </label>
          <label className="text-xs text-muted">
            Date
            <input
              type="date"
              max={today}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="mt-0.5 block rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
            />
          </label>
          <label className="min-w-[8rem] flex-1 text-xs text-muted">
            Note
            <input
              type="text"
              maxLength={200}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. starting balance"
              className="mt-0.5 block w-full rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
            />
          </label>
          <button
            type="button"
            disabled={busy || !ready || !amount || !note.trim()}
            onClick={() => void addOneOff()}
            className="rounded-md bg-tan-dark px-4 py-1.5 text-sm font-bold text-cream disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Add one-off amount'}
          </button>
        </div>
      ) : null}
      {err ? <p className="mt-2 text-sm text-red-700">{err}</p> : null}
    </div>
  );
}
