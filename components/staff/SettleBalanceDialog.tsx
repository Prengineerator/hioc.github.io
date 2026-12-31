'use client';

// Settle the BALANCE of a paid dine-in bill that was changed after it was paid
// (lib/orders/paidChange.ts) — POST /api/orders/[id]/balance.
//
//   balance > 0  "Collect ₹130": the same payment step as any settle (cash with
//                change, UPI, card, a dining app, a split, the round-off), for
//                the balance only. The tenders are added beside the ones the
//                bill was paid with. "Let it go…" writes it off with a reason
//                (a manager for more than ₹50, as for a short settle).
//   balance < 0  "Give back ₹105": ask how the money actually went back: cash
//                from the drawer (even for a UPI or card bill), or on a tender
//                the bill was paid with. Optionally why. Needs the refund permission — the server says so if not.
//
// Money is never decided here: the balance and what each tender took are the
// server's, and every rule is re-checked by the route.
//
// Once settled, the dialog stays open on a short confirmation with "Print
// updated bill": the customer's paper bill is the old one, and the counter
// doesn't print bills unasked unless it is set to (auto-print bill — then the
// updated one prints straight away, by the same rule as any settle).

import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { PosPaymentPanel, type SettleAdjustmentInput } from '@/components/staff/PosPaymentModal';
import { openDrawerIfCash } from '@/lib/desktop/drawer';
import { balanceOf, settledInr } from '@/lib/orders/paidChange';
import { STAFF_SETTLE_SHORT_LIMIT_INR, type PaymentPart } from '@/lib/orders/payments';
import { PAYMENT_METHOD_LABEL } from '@/lib/print/labels';
import { formatOrderNumber } from '@/lib/utils/orderNumber';
import type { Order, OrderItem } from '@/lib/types';

type OrderWithItems = Order & { items: OrderItem[] };

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

const LET_GO_REASONS = ['Customer left', 'Service recovery', 'Other'] as const;

export function SettleBalanceDialog({
  order,
  onClose,
  onDone,
  onPrintBill,
  autoPrintBill = false,
}: {
  order: OrderWithItems;
  onClose: () => void;
  /**
   * Settled, and the staffer is finished with the confirmation (Done, or the
   * dialog closed). `order` is the server's updated order; `message` says what
   * happened, for a toast.
   */
  onDone: (order: OrderWithItems, message: string) => void;
  /** Queue this order's bill on the counter's printer (the page's print dock). */
  onPrintBill: (orderId: string) => void;
  /** This counter prints a bill on every settle (settlePrintPlan): print the updated one unasked. */
  autoPrintBill?: boolean;
}) {
  const balance = balanceOf(order);
  const billInr = order.total_inr ?? order.subtotal_inr;
  const paidInr = settledInr(order);
  const number = formatOrderNumber(order.order_number);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerNote, setDrawerNote] = useState<string | null>(null);
  // Settled: the confirmation step, with the bill to print.
  const [settled, setSettled] = useState<{ order: OrderWithItems; message: string } | null>(null);
  const [billPrinted, setBillPrinted] = useState(false);

  function complete(updated: OrderWithItems, message: string) {
    setSettled({ order: updated, message });
    if (autoPrintBill) {
      onPrintBill(updated.id);
      setBillPrinted(true);
    }
  }

  function printBill() {
    if (!settled) return;
    onPrintBill(settled.order.id);
    setBillPrinted(true);
  }

  function finish() {
    if (settled) onDone(settled.order, settled.message);
  }

  async function send(body: Record<string, unknown>): Promise<{ order: OrderWithItems; change_due_inr?: number } | null> {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${order.id}/balance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as
        | { order?: OrderWithItems; change_due_inr?: number; error?: string }
        | null;
      if (!res.ok || !data?.order) {
        setError(data?.error ?? 'Could not settle the balance. Try again.');
        return null;
      }
      return { order: data.order, change_due_inr: data.change_due_inr };
    } catch {
      setError('Could not settle the balance. Check the connection and try again.');
      return null;
    } finally {
      setSubmitting(false);
    }
  }

  // --- Collect -------------------------------------------------------------
  const [letGo, setLetGo] = useState(false);
  const [letGoChoice, setLetGoChoice] = useState<string>(LET_GO_REASONS[0]);
  const [letGoText, setLetGoText] = useState('');
  const letGoReason = letGoChoice === 'Other' ? letGoText.trim() : letGoChoice;

  async function collect(parts: PaymentPart[] | null, adjustment?: SettleAdjustmentInput) {
    if (!parts || submitting) return;
    // The drawer opens on the Cash tap itself — the staffer is holding the notes.
    void openDrawerIfCash(parts, { orderId: order.id }).then((err) => setDrawerNote(err));
    const done = await send(adjustment ? { action: 'collect', parts, adjustment } : { action: 'collect', parts });
    if (!done) return;
    const change = done.change_due_inr ?? 0;
    complete(done.order, `#${number} balance collected${change > 0 ? ` · give ${rupees(change)} change` : ''}`);
  }

  async function writeOff() {
    if (submitting || letGoReason.length < 3) return;
    const done = await send({ action: 'write_off', amount_inr: balance, reason: letGoReason });
    if (done) complete(done.order, `#${number} · ${rupees(balance)} balance let go`);
  }

  // --- Give back -----------------------------------------------------------
  const owed = -balance;
  const [tenders, setTenders] = useState<{ method: string; amount_inr: number }[]>([]);
  const [method, setMethod] = useState('');
  const [note, setNote] = useState('');
  useEffect(() => {
    if (balance >= 0) return undefined;
    let cancelled = false;
    fetch(`/api/orders/${order.id}/payment`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { tenders: [] }))
      .then((d: { tenders?: { method: string; amount_inr: number }[] }) => {
        if (cancelled) return;
        // One row per method, as the refund rule counts them.
        const byMethod = new Map<string, number>();
        for (const t of d.tenders ?? []) byMethod.set(t.method, (byMethod.get(t.method) ?? 0) + t.amount_inr);
        const list = [...byMethod.entries()].map(([m, amount_inr]) => ({ method: m, amount_inr }));
        setTenders(list);
        // Preselect only an all-cash bill. With UPI or card on it the staffer
        // must say how the money went back: a preselected "UPI" on money handed
        // over in cash leaves the drawer short at day end.
        if (list.length === 1 && list[0].method === 'cash') setMethod('cash');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [balance, order.id, owed]);

  async function giveBack() {
    if (submitting || !method) return;
    if (method === 'cash') {
      void openDrawerIfCash([{ method: 'cash' }], { orderId: order.id }).then((err) => setDrawerNote(err));
    }
    const done = await send({ action: 'give_back', amount_inr: owed, method, ...(note.trim() ? { reason: note.trim() } : {}) });
    if (!done) return;
    const how = method === 'cash' ? 'from the drawer' : `on ${PAYMENT_METHOD_LABEL[method] ?? method}`;
    complete(done.order, `#${number} · ${rupees(owed)} given back ${how}`);
  }

  // Cash is always offered, whatever the bill was paid with.
  const paidCash = tenders.find((t) => t.method === 'cash')?.amount_inr ?? 0;
  const options = tenders.length === 0 ? [] : [{ method: 'cash', amount_inr: paidCash }, ...tenders.filter((t) => t.method !== 'cash')];

  const itemCount = order.items.filter((i) => !i.voided).reduce((n, i) => n + i.quantity, 0);

  return (
    <Modal
      open
      onClose={settled ? finish : submitting ? () => {} : onClose}
      title={balance > 0 ? `Collect balance · #${number}` : `Give back · #${number}`}
      subtitle={order.table_label ? `Table ${order.table_label}` : undefined}
    >
      {settled ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="rounded-md bg-green-50 px-4 py-3 text-sm font-bold text-green-800">
            ✓ {settled.message}
          </p>
          <div className="rounded-md border border-line px-4 py-3 text-sm text-charcoal">
            <Row label="Bill now" value={rupees(settled.order.total_inr ?? settled.order.subtotal_inr)} />
            <p className="mt-1 text-xs text-muted">Settled in full — the customer&rsquo;s earlier paper bill is out of date.</p>
          </div>
          {billPrinted ? (
            <p className="text-xs font-bold text-charcoal">The updated bill has been sent to the printer.</p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={printBill}
              className={
                'min-h-[44px] flex-1 rounded-md px-4 text-sm font-bold ' +
                (billPrinted
                  ? 'border border-line text-charcoal hover:border-tan'
                  : 'bg-tan-dark text-cream hover:bg-tan-darker')
              }
            >
              {billPrinted ? 'Print again' : 'Print updated bill'}
            </button>
            <button
              type="button"
              onClick={finish}
              className={
                'min-h-[44px] rounded-md px-5 text-sm font-bold ' +
                (billPrinted ? 'bg-tan-dark text-cream hover:bg-tan-darker' : 'border border-line text-charcoal hover:border-tan')
              }
            >
              Done
            </button>
          </div>
        </div>
      ) : balance > 0 ? (
        letGo ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-charcoal">
              Let the <span className="font-bold">{rupees(balance)}</span> balance go — it is recorded as a settlement
              discount with your reason.
              {balance > STAFF_SETTLE_SHORT_LIMIT_INR ? ` More than ₹${STAFF_SETTLE_SHORT_LIMIT_INR} needs a manager.` : ''}
            </p>
            <label className="text-xs font-bold text-charcoal" htmlFor="balance-let-go">
              Reason
            </label>
            <select
              id="balance-let-go"
              value={letGoChoice}
              disabled={submitting}
              onChange={(e) => setLetGoChoice(e.target.value)}
              className="min-h-[44px] w-full rounded-md border border-line bg-white px-3 text-sm"
            >
              {LET_GO_REASONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            {letGoChoice === 'Other' ? (
              <input
                value={letGoText}
                disabled={submitting}
                onChange={(e) => setLetGoText(e.target.value)}
                maxLength={200}
                placeholder="Reason…"
                aria-label="Reason"
                className="min-h-[44px] w-full rounded-md border border-line px-3 text-sm"
              />
            ) : null}
            {error ? (
              <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                {error}
              </p>
            ) : null}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void writeOff()}
                disabled={submitting || letGoReason.length < 3}
                className="min-h-[44px] flex-1 rounded-md bg-charcoal px-4 text-sm font-bold text-cream disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting ? 'Saving…' : `Let ${rupees(balance)} go`}
              </button>
              <button
                type="button"
                onClick={() => {
                  setLetGo(false);
                  setError(null);
                }}
                disabled={submitting}
                className="min-h-[44px] rounded-md border border-line px-4 text-sm font-bold text-charcoal"
              >
                Back
              </button>
            </div>
          </div>
        ) : (
          <>
            <PosPaymentPanel
              mode="settle"
              bill={{
                subtotal_inr: balance,
                tax_inr: 0,
                packaging_inr: 0,
                discount_inr: 0,
                pass_discount_inr: 0,
                offer_discount_inr: 0,
                total_inr: balance,
              }}
              balanceOf={{ billInr, paidInr }}
              contextLabel="Balance after a change"
              contextDetail={`${itemCount} item${itemCount === 1 ? '' : 's'} on the bill`}
              orderType={order.order_type}
              tableLabel={order.table_label || null}
              itemCount={itemCount}
              phone=""
              onPhoneChange={() => {}}
              submitting={submitting}
              error={error}
              onSubmit={(parts, adjustment) => void collect(parts, adjustment)}
              onClose={onClose}
            />
            <button
              type="button"
              onClick={() => {
                setLetGo(true);
                setError(null);
              }}
              disabled={submitting}
              className="mt-3 w-full text-center text-xs font-bold text-muted underline disabled:opacity-50"
            >
              Customer can’t pay it? Let it go…
            </button>
          </>
        )
      ) : (
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-line px-4 py-3 text-sm text-charcoal">
            <Row label="Paid" value={rupees(paidInr)} />
            <Row label="Bill now" value={rupees(billInr)} />
            <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
              <span className="font-bold">To give back</span>
              <span className="text-lg font-bold text-tan-dark">{rupees(owed)}</span>
            </div>
          </div>

          <p className="text-xs font-bold text-charcoal">How are you giving it back?</p>
          {tenders.length === 0 ? (
            <p className="text-xs text-muted">Loading how the bill was paid…</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {options.map((t) => {
                const isCash = t.method === 'cash';
                const short = !isCash && t.amount_inr < owed;
                return (
                  <button
                    key={t.method}
                    type="button"
                    disabled={submitting || short}
                    onClick={() => setMethod(t.method)}
                    title={short ? `Only ${rupees(t.amount_inr)} was paid by ${PAYMENT_METHOD_LABEL[t.method] ?? t.method}` : undefined}
                    className={
                      'min-h-[44px] rounded-md border px-3 text-sm font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ' +
                      (method === t.method ? 'border-tan bg-tan-dark text-cream' : 'border-line text-charcoal hover:border-tan')
                    }
                  >
                    {isCash ? 'Cash from the drawer' : `${PAYMENT_METHOD_LABEL[t.method] ?? t.method} · paid ${rupees(t.amount_inr)}`}
                  </button>
                );
              })}
            </div>
          )}
          <p className="text-xs text-muted">
            {method === 'cash'
              ? `Hand ${rupees(owed)} back from the drawer. Day end will expect that much less cash.`
              : method
                ? `Only if you are sending ${rupees(owed)} on ${PAYMENT_METHOD_LABEL[method] ?? method}. If you hand over notes, choose cash.`
                : 'Choose how the customer actually gets the money.'}
          </p>

          <label htmlFor="give-back-note" className="text-xs font-bold text-charcoal">
            Note <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id="give-back-note"
            value={note}
            disabled={submitting}
            onChange={(e) => setNote(e.target.value)}
            maxLength={200}
            placeholder="e.g. Brownie taken off"
            className="min-h-[44px] w-full rounded-md border border-line px-3 text-sm"
          />

          {error ? (
            <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              {error}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void giveBack()}
              disabled={submitting || !method}
              className="min-h-[44px] flex-1 rounded-md bg-tan-dark px-4 text-sm font-bold text-cream hover:bg-tan-darker disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Recording…' : `Give back ${rupees(owed)}`}
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="min-h-[44px] rounded-md border border-line px-4 text-sm font-bold text-charcoal"
            >
              Later
            </button>
          </div>
        </div>
      )}
      {drawerNote ? <p className="mt-2 text-xs font-bold text-red-700">{drawerNote}</p> : null}
    </Modal>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between py-0.5">
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}
