// Order state machine (F1 / XC-041) — the single source of truth for which
// lifecycle transitions are legal, who may perform them, and what each one
// requires. Both the transition API (app/api/orders/[id]/status) and the UIs
// import from here so the rules can never drift between server and client.
//
// Spec: docs/PHASE-1-SPEC.md §F1.

import type { ActorRole, NotificationEvent, OrderStatus, OrderType, PaymentStatus } from '@/lib/types';

export const TERMINAL_STATUSES: readonly OrderStatus[] = [
  'completed',
  'rejected',
  'cancelled',
];

export function isTerminal(status: OrderStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

// Actors permitted to drive an order. 'system' performs the implicit
// (create)→received transition; 'owner' inherits every staff permission
// (OWN-002) plus the manager cancel override.
type TransitionActor = ActorRole;

// Extra order facts a guard may consult to decide a transition (FND3-5). All
// optional so pure state-machine callers (the UIs, most tests) can omit it —
// only the settlement guard needs them.
export interface TransitionContext {
  orderType?: OrderType;
  paymentStatus?: PaymentStatus;
  isComp?: boolean;
  /**
   * What is still owed on a paid bill changed after it was paid
   * (orders.balance_due_inr, lib/orders/paidChange.ts). Absent / ≤ 0 = nothing
   * owed: a balance the café owes BACK never holds an order.
   */
  balanceDueInr?: number;
}

export interface TransitionRule {
  // `null` = a create/entry transition (there is no prior status). FND3-3/5
  // moved order entry into the table so the machine — not the route — owns it.
  from: OrderStatus | null;
  to: OrderStatus;
  actors: readonly TransitionActor[];
  requiresReason?: boolean;
  // Which customer notification (if any) fires on this transition (F4).
  notify?: NotificationEvent;
  // Overnight-close rules (OC-4): visible to the `system` actor only. For every
  // other actor, and for findTransition, the pair reads as if the rule did not
  // exist (accepted/preparing → completed stays 'not_allowed').
  systemCloseOnly?: boolean;
  // Optional business-rule guard evaluated AFTER the actor + reason checks
  // (FND3-5, e.g. dine-in must be settled before it completes). Returns
  // `{ ok: false, code, message }` to block with a specific reason.
  guard?: (ctx: TransitionContext) => { ok: boolean; code?: string; message?: string };
}

function systemCloseGuard(ctx: TransitionContext): { ok: boolean; code?: string; message?: string } {
  if (ctx.paymentStatus !== 'paid' || (ctx.balanceDueInr ?? 0) > 0) {
    return { ok: false, code: 'payment_required', message: 'Only a paid order with nothing owed can be closed automatically' };
  }
  return { ok: true };
}

// The allowed-transitions table from docs/PHASE-1-SPEC.md §F1. Anything not
// listed here is a 409. Staff permissions are automatically granted to owner
// (see canTransition) so rules only ever name 'staff' where owner also applies.
export const TRANSITIONS: readonly TransitionRule[] = [
  // (create) → … — machine-owned entry points (FND3-3/5). `system` seeds the
  // web/online lifecycle; `accepted` is the staff/POS dine-in create that skips
  // 'received' (owner/manager inherit the staff rule via actorSatisfies).
  { from: null, to: 'received', actors: ['system'] },
  { from: null, to: 'placed', actors: ['system'] },
  { from: null, to: 'accepted', actors: ['staff'] },
  // received → …
  { from: 'received', to: 'accepted', actors: ['staff'], notify: 'accepted' },
  { from: 'received', to: 'rejected', actors: ['staff'], requiresReason: true, notify: 'rejected' },
  { from: 'received', to: 'cancelled', actors: ['customer', 'staff'], requiresReason: true, notify: 'cancelled' },
  // accepted → …
  { from: 'accepted', to: 'preparing', actors: ['staff'] },
  { from: 'accepted', to: 'cancelled', actors: ['staff'], requiresReason: true, notify: 'cancelled' },
  // preparing → …
  { from: 'preparing', to: 'ready', actors: ['staff'], notify: 'ready' },
  { from: 'preparing', to: 'cancelled', actors: ['owner'], requiresReason: true, notify: 'cancelled' },
  // ready → …
  {
    from: 'ready',
    to: 'completed',
    actors: ['staff'],
    // FND3-5 / POS-2: an order must be settled before it can complete —
    // payment_status 'paid', or an explicit manager comp (isComp). This used to
    // cover dine-in only, so an unpaid takeaway or pay-at-counter web order
    // could be completed with the money never collected. A context-free call
    // (how the UIs ask "is this a legal move?") has no payment facts and is
    // left to the server, which always passes them.
    //
    // A paid bill changed afterwards that still has money owed on it is held
    // the same way: completing it would let the table leave without paying the
    // difference. Collect it, or let it go with a reason, on Settle.
    guard: (ctx) => {
      if (!(ctx.paymentStatus === undefined || ctx.paymentStatus === 'paid' || !!ctx.isComp)) {
        return { ok: false, code: 'payment_required', message: 'Collect payment before completing this order' };
      }
      if ((ctx.balanceDueInr ?? 0) > 0 && !ctx.isComp) {
        return {
          ok: false,
          code: 'payment_required',
          message: `Collect the ₹${ctx.balanceDueInr} balance before completing this order`,
        };
      }
      return { ok: true };
    },
  },
  // A ready order nobody collects can be cancelled by a manager (H4) rather
  // than wrongly force-completed (which would earn loyalty on an uncollected order).
  // The overnight close below is the owner-approved exception: it completes PAID
  // orders only, system-only (docs/OVERNIGHT-CLOSE-SPEC.md).
  { from: 'ready', to: 'cancelled', actors: ['owner'], requiresReason: true, notify: 'cancelled' },
  // 'placed' = online-payment order not yet captured. System promotes it to
  // 'received' on capture; the customer may abandon it, and a manager (or the
  // auto-expiry sweep) may cancel it (H4/H5).
  { from: 'placed', to: 'received', actors: ['system'] },
  { from: 'placed', to: 'cancelled', actors: ['owner', 'customer', 'system'], requiresReason: true, notify: 'cancelled' },
  // Overnight close (docs/OVERNIGHT-CLOSE-SPEC.md, OC-4): the system alone may
  // complete a PAID order with nothing owed that staff left open. No staff,
  // owner or customer gains a move, and there is no `notify` (OC-6). Unlike the
  // staff rule above, payment must be stated: an absent payment status fails, and
  // a comp plays no part. For ready → completed this rule sits AFTER the staff
  // rule; canTransition picks the rule the actor satisfies.
  { from: 'accepted', to: 'completed', actors: ['system'], systemCloseOnly: true, guard: systemCloseGuard },
  { from: 'preparing', to: 'completed', actors: ['system'], systemCloseOnly: true, guard: systemCloseGuard },
  { from: 'ready', to: 'completed', actors: ['system'], systemCloseOnly: true, guard: systemCloseGuard },
];

// owner can do anything staff can (OWN-002) — expand actor sets accordingly.
function actorSatisfies(rule: TransitionRule, actorRole: TransitionActor): boolean {
  if (rule.actors.includes(actorRole)) return true;
  // owner inherits every 'staff' rule.
  if (actorRole === 'owner' && rule.actors.includes('staff')) return true;
  return false;
}

export function findTransition(
  from: OrderStatus | null,
  to: OrderStatus,
): TransitionRule | undefined {
  return TRANSITIONS.find((t) => t.from === from && t.to === to && !t.systemCloseOnly);
}

export interface TransitionCheck {
  ok: boolean;
  code?: 'not_allowed' | 'forbidden_actor' | 'reason_required' | 'payment_required';
  message?: string;
  rule?: TransitionRule;
}

/**
 * Validates a requested transition against the state machine. Returns
 * `{ ok: true, rule }` when legal, or `{ ok: false, code, message }`
 * describing exactly why it was rejected (used to pick 409 vs 403 vs 400).
 */
export function canTransition(
  from: OrderStatus | null,
  to: OrderStatus,
  actorRole: TransitionActor,
  reason?: string,
  context?: TransitionContext,
): TransitionCheck {
  // The overnight-close rules are the system's alone; every other actor sees the
  // table exactly as it was before them (staff rule first, or no rule at all).
  const rule =
    (actorRole === 'system'
      ? TRANSITIONS.find((t) => t.from === from && t.to === to && actorSatisfies(t, actorRole))
      : undefined) ?? findTransition(from, to);
  if (!rule) {
    return {
      ok: false,
      code: 'not_allowed',
      message: `Illegal transition ${from} → ${to}`,
    };
  }
  if (!actorSatisfies(rule, actorRole)) {
    return {
      ok: false,
      code: 'forbidden_actor',
      message: `A ${actorRole} may not perform ${from} → ${to}`,
      rule,
    };
  }
  if (rule.requiresReason && (!reason || reason.trim().length === 0)) {
    return {
      ok: false,
      code: 'reason_required',
      message: `Transition ${from} → ${to} requires a reason`,
      rule,
    };
  }
  const g = rule.guard?.(context ?? {});
  if (g && !g.ok) {
    return { ok: false, code: g.code as TransitionCheck['code'], message: g.message, rule };
  }
  return { ok: true, rule };
}

// ---- UI helpers (safe to import into client components) --------------------

// The lanes the staff board groups active orders into (S1), in flow order.
export const ACTIVE_LANES: readonly OrderStatus[] = [
  'received',
  'accepted',
  'preparing',
  'ready',
];

// The primary forward action a staff member takes from each status, for the
// single-tap "advance" button on a card. Reject/cancel are separate actions.
export const PRIMARY_NEXT: Partial<Record<OrderStatus, OrderStatus>> = {
  received: 'accepted',
  accepted: 'preparing',
  preparing: 'ready',
  ready: 'completed',
};

export const STATUS_LABELS: Record<OrderStatus, string> = {
  placed: 'Placed',
  received: 'New',
  accepted: 'Accepted',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

// The customer-facing progress track (C1). Terminal negative states are shown
// separately, not as a step on this track.
export const CUSTOMER_PROGRESS: readonly OrderStatus[] = [
  'received',
  'accepted',
  'preparing',
  'ready',
  'completed',
];
