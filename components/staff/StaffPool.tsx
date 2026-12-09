'use client';

// Staff Pool (docs/STAFF-POOL-SPEC.md) — "My pool". Shows only the signed-in
// person's own pool: /api/pool/me decides whose it is, nothing here sends an id.

import { useCallback, useEffect, useState } from 'react';
import { POOL_EMERGENCY_LABELS, type PoolEmergencyType } from '@/lib/payroll/pool';

interface Limit {
  allowed: boolean;
  limitInr: number;
  reason?: string;
  opensOn?: string;
  halfSalaryInr: number;
  availableInr: number;
}

interface HistoryItem {
  kind: 'monthly' | 'oneoff' | 'withdrawal' | 'ff';
  date: string;
  amountInr: number;
}

interface MyRequest {
  id: string;
  amountInr: number;
  emergencyType: string;
  explanation: string;
  status: string;
  requestedAt: string;
  decidedAt: string | null;
  decisionNote: string;
  paid: boolean;
  paidWith: string | null;
}

interface MyPool {
  balanceInr: number;
  availableInr: number;
  closed: boolean;
  limit: Limit;
  history: HistoryItem[];
  requests: MyRequest[];
  hasOpenRequest: boolean;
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

function monthLabel(iso: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(iso);
  if (!m) return iso;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function isoToIstDate(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10);
}

function historyLabel(h: HistoryItem): string {
  if (h.kind === 'monthly') return `Added for ${monthLabel(h.date)}`;
  if (h.kind === 'oneoff') return 'One-off addition';
  if (h.kind === 'ff') return `Paid out in full and final, ${monthLabel(h.date)}`;
  return `Withdrawal paid with ${monthLabel(h.date)}`;
}

function statusText(r: MyRequest): string {
  if (r.status === 'requested') return 'Waiting for the owner';
  if (r.status === 'withdrawn') return 'Withdrawn by you';
  if (r.status === 'declined') return 'Declined';
  if (r.paid) return `Approved, paid with ${r.paidWith ? monthLabel(r.paidWith) : 'your salary'}`;
  return 'Approved, will be paid with your next salary';
}

export function StaffPool() {
  const [pool, setPool] = useState<MyPool | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [type, setType] = useState<PoolEmergencyType>('medical');
  const [explanation, setExplanation] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/pool/me', { cache: 'no-store' });
      if (!res.ok) {
        setError((await res.json().catch(() => ({}))).error ?? 'Could not load your pool.');
        setPool(null);
        return;
      }
      setPool(await res.json());
    } catch {
      setError('Could not load your pool.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function ask() {
    const n = Number(amount);
    if (!Number.isInteger(n) || n < 1) {
      setFormError('Enter the amount in whole rupees.');
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      const res = await fetch('/api/pool/me', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_inr: n, emergency_type: type, explanation }),
      });
      if (!res.ok) {
        setFormError((await res.json().catch(() => ({}))).error ?? 'Could not send your request.');
        return;
      }
      setAmount('');
      setExplanation('');
      await load();
    } catch {
      setFormError('Could not send your request.');
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(id: string) {
    setBusy(true);
    setFormError('');
    try {
      const res = await fetch('/api/pool/me', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) {
        setFormError((await res.json().catch(() => ({}))).error ?? 'Could not withdraw the request.');
        return;
      }
      await load();
    } catch {
      setFormError('Could not withdraw the request.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <h1 className="text-2xl font-bold text-charcoal">My pool</h1>
      <p className="mt-1 text-sm text-muted">
        The café adds to your pool every month, on top of your salary. You can ask for an
        emergency withdrawal. The owner decides.
      </p>

      {loading ? <p className="mt-6 text-sm text-muted">Loading…</p> : null}
      {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}

      {pool ? (
        <>
          <div className="mt-6 grid grid-cols-2 gap-3">
            <div className="rounded-md border border-line bg-white px-3 py-3">
              <p className="text-[11px] uppercase tracking-[0.15em] text-muted">Your balance</p>
              <p className="mt-1 text-xl font-bold text-charcoal">{rupees(pool.balanceInr)}</p>
            </div>
            <div className="rounded-md border border-line bg-white px-3 py-3">
              <p className="text-[11px] uppercase tracking-[0.15em] text-muted">Must stay in the pool</p>
              <p className="mt-1 text-xl font-bold text-charcoal">{rupees(pool.limit.halfSalaryInr)}</p>
              <p className="text-[11px] text-muted">Half a month&apos;s salary</p>
            </div>
          </div>

          {pool.closed ? (
            <p className="mt-4 rounded-md border border-line bg-white p-3 text-sm text-charcoal">
              Your pool is closed. Your balance was paid out in your full and final payslip.
            </p>
          ) : (
            <div className="mt-4 rounded-md border border-line bg-white p-3">
              <h2 className="text-sm font-bold text-charcoal">Ask for an emergency withdrawal</h2>
              {pool.limit.allowed ? (
                <p className="mt-1 text-sm text-charcoal">
                  You can ask for up to <strong>{rupees(pool.limit.limitInr)}</strong> now.
                  <span className="block text-xs text-muted">
                    Half of {rupees(pool.limit.availableInr)} available is{' '}
                    {rupees(Math.floor(pool.limit.availableInr / 2))}, and{' '}
                    {rupees(Math.max(0, pool.limit.availableInr - pool.limit.halfSalaryInr))} is above the{' '}
                    {rupees(pool.limit.halfSalaryInr)} that must stay. The lower one is your limit.
                  </span>
                </p>
              ) : (
                <p className="mt-1 text-sm text-charcoal">{pool.limit.reason ?? 'You cannot ask right now.'}</p>
              )}

              {pool.hasOpenRequest ? (
                <p className="mt-2 text-xs text-muted">
                  You have a request waiting. Withdraw it first if you want to ask again.
                </p>
              ) : pool.limit.allowed ? (
                <div className="mt-3 space-y-2">
                  <label className="block text-xs text-muted">
                    What kind of emergency
                    <select
                      value={type}
                      onChange={(e) => setType(e.target.value as PoolEmergencyType)}
                      className="mt-0.5 block w-full rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
                    >
                      {(Object.keys(POOL_EMERGENCY_LABELS) as PoolEmergencyType[]).map((k) => (
                        <option key={k} value={k}>
                          {POOL_EMERGENCY_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-xs text-muted">
                    Tell the owner what happened (10 to 300 characters)
                    <textarea
                      rows={3}
                      maxLength={300}
                      value={explanation}
                      onChange={(e) => setExplanation(e.target.value)}
                      className="mt-0.5 block w-full rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
                    />
                  </label>
                  <label className="block text-xs text-muted">
                    Amount ₹
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={pool.limit.limitInr}
                      step={1}
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      className="mt-0.5 block w-36 rounded-md border border-[#ddd] px-2 py-1.5 text-sm text-charcoal"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={busy || !amount || explanation.trim().length < 10}
                    onClick={() => void ask()}
                    className="rounded-md bg-tan-dark px-4 py-2 text-sm font-bold text-cream disabled:opacity-50"
                  >
                    {busy ? 'Sending…' : 'Send request'}
                  </button>
                </div>
              ) : null}
              {formError ? <p className="mt-2 text-sm text-red-700">{formError}</p> : null}
            </div>
          )}

          <div className="mt-4 rounded-md border border-line bg-white p-3">
            <h2 className="text-sm font-bold text-charcoal">My requests</h2>
            {pool.requests.length === 0 ? (
              <p className="mt-1 text-sm text-muted">No requests yet.</p>
            ) : (
              <ul className="mt-2 space-y-3">
                {pool.requests.map((r) => (
                  <li key={r.id} className="text-sm text-charcoal">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <strong>{rupees(r.amountInr)}</strong>
                      <span className="text-muted">{dateLabel(isoToIstDate(r.requestedAt))}</span>
                      <span>{statusText(r)}</span>
                      {r.status === 'requested' ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void withdraw(r.id)}
                          className="rounded-md border border-red-700 px-2 py-0.5 text-xs font-bold text-red-700 disabled:opacity-40"
                        >
                          Withdraw request
                        </button>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted">
                      {POOL_EMERGENCY_LABELS[r.emergencyType as PoolEmergencyType] ?? r.emergencyType}:{' '}
                      {r.explanation}
                    </p>
                    {r.status === 'declined' && r.decisionNote ? (
                      <p className="text-xs text-muted">Owner&apos;s note: {r.decisionNote}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-4 rounded-md border border-line bg-white p-3">
            <h2 className="text-sm font-bold text-charcoal">History</h2>
            {pool.history.length === 0 ? (
              <p className="mt-1 text-sm text-muted">Nothing added yet.</p>
            ) : (
              <ul className="mt-2 space-y-1">
                {pool.history.map((h, i) => (
                  <li key={`${h.kind}-${h.date}-${i}`} className="flex flex-wrap items-center gap-x-3 text-sm text-charcoal">
                    <span className="w-24 shrink-0 text-muted">{dateLabel(h.date)}</span>
                    <span className="min-w-0 flex-1 break-words">{historyLabel(h)}</span>
                    <strong className={h.kind === 'withdrawal' || h.kind === 'ff' ? 'text-red-700' : ''}>
                      {h.kind === 'withdrawal' || h.kind === 'ff' ? '−' : '+'}
                      {rupees(h.amountInr)}
                    </strong>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
