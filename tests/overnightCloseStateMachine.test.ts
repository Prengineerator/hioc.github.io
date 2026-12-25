import { describe, expect, it } from 'vitest';
import { canTransition, findTransition, TRANSITIONS } from '@/lib/orders/stateMachine';
import type { OrderStatus } from '@/lib/types';

const paid = { paymentStatus: 'paid' as const, balanceDueInr: 0 };

describe('system close (OC-4)', () => {
  it.each(['accepted', 'preparing', 'ready'] as OrderStatus[])('system completes a paid %s order', (from) => {
    const r = canTransition(from, 'completed', 'system', undefined, paid);
    expect(r.ok).toBe(true);
    expect(r.rule?.notify).toBeUndefined();
  });

  it('allows a credit balance (owed back, negative) as nothing owed', () => {
    expect(canTransition('ready', 'completed', 'system', undefined, { ...paid, balanceDueInr: -30 }).ok).toBe(true);
  });

  it.each(['accepted', 'preparing', 'ready'] as OrderStatus[])('refuses %s when unpaid, absent, comp or owing', (from) => {
    expect(canTransition(from, 'completed', 'system', undefined, { paymentStatus: 'unpaid' }).ok).toBe(false);
    expect(canTransition(from, 'completed', 'system', undefined, {}).ok).toBe(false);
    expect(canTransition(from, 'completed', 'system').ok).toBe(false);
    expect(canTransition(from, 'completed', 'system', undefined, { paymentStatus: 'unpaid', isComp: true }).ok).toBe(false);
    const owing = canTransition(from, 'completed', 'system', undefined, { ...paid, balanceDueInr: 150 });
    expect(owing.ok).toBe(false);
    expect(owing.code).toBe('payment_required');
  });

  it.each(['placed', 'received', 'completed', 'rejected', 'cancelled'] as OrderStatus[])('refuses from %s', (from) => {
    expect(canTransition(from, 'completed', 'system', undefined, paid).ok).toBe(false);
  });

  it('staff, owner and customer get the old not_allowed refusal for skip-step completes, paid or not', () => {
    for (const actor of ['staff', 'owner', 'customer'] as const) {
      for (const from of ['accepted', 'preparing'] as OrderStatus[]) {
        for (const ctx of [paid, { paymentStatus: 'unpaid' as const }, undefined]) {
          const r = canTransition(from, 'completed', actor, undefined, ctx);
          expect(r.ok).toBe(false);
          expect(r.code).toBe('not_allowed');
          expect(r.message).toBe(`Illegal transition ${from} → completed`);
        }
      }
    }
    expect(findTransition('accepted', 'completed')).toBeUndefined();
    expect(findTransition('preparing', 'completed')).toBeUndefined();
  });

  it('ready -> completed for customer stays forbidden_actor, as before', () => {
    const r = canTransition('ready', 'completed', 'customer', undefined, paid);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('forbidden_actor');
  });

  it('the staff ready -> completed rule is unchanged', () => {
    expect(canTransition('ready', 'completed', 'staff').ok).toBe(true); // context-free
    expect(canTransition('ready', 'completed', 'staff', undefined, { paymentStatus: 'paid' }).ok).toBe(true);
    expect(canTransition('ready', 'completed', 'owner', undefined, { paymentStatus: 'unpaid' }).ok).toBe(false);
    expect(canTransition('ready', 'completed', 'staff', undefined, { paymentStatus: 'unpaid', isComp: true }).ok).toBe(true);
    expect(canTransition('ready', 'completed', 'staff', undefined, { paymentStatus: 'paid', balanceDueInr: 150 }).ok).toBe(false);
    expect(canTransition('ready', 'completed', 'staff').rule?.actors).toEqual(['staff']);
  });

  it('only system rules were added', () => {
    const added = TRANSITIONS.filter((t) => t.to === 'completed');
    expect(added.filter((t) => !t.actors.includes('system')).map((t) => t.from)).toEqual(['ready']);
  });
});
