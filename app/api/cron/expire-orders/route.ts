import { NextResponse } from 'next/server';
import { createAdminSupabaseClient } from '@/lib/supabase-server';
import { errorResponse } from '@/lib/api/http';
import { reverseForOrder } from '@/lib/loyalty/ledger';
import { broadcastOrderEvent } from '@/lib/realtime/broadcast';
import { fetchOrderPaymentAttempts } from '@/lib/payments/gateway';
import { captureGatewayPayment } from '@/lib/payments/reconcile';
import { closePaidOrdersLeftOpen } from '@/lib/orders/overnightClose';
import { expireStaleShopOrders, sweepDeliveredShopOrders } from '@/lib/shop/lifecycle';

export const dynamic = 'force-dynamic';

// Orders stuck at 'placed' (online payment started, never captured) older than
// this are auto-cancelled so they don't linger forever (H5 / Phase-2 DoD:
// "failed/abandoned online payments … auto-expire").
const EXPIRE_AFTER_MIN = 30;

type GatewayCheck = 'captured' | 'unpaid' | 'unknown';

// Before expiring, ask Razorpay whether the order was actually paid — without
// a webhook (or if it was missed), a customer who paid and closed the tab
// would otherwise have a paid order cancelled. A captured payment is recorded
// and the order moves into the staff queue instead. 'unknown' (gateway
// unreachable/unconfigured, or a payment still only 'authorized') means don't
// cancel this run; the next run retries.
async function reconcileWithGateway(
  admin: ReturnType<typeof createAdminSupabaseClient>,
  orderId: string,
): Promise<GatewayCheck> {
  const { data: payments, error } = await admin
    .from('payments')
    .select('gateway_order_id')
    .eq('order_id', orderId)
    .eq('gateway', 'razorpay');
  if (error) return 'unknown';

  let result: GatewayCheck = 'unpaid';
  for (const p of payments ?? []) {
    if (!p.gateway_order_id) continue;
    const attempts = await fetchOrderPaymentAttempts(p.gateway_order_id as string);
    if (!attempts) {
      result = 'unknown';
      continue;
    }
    const captured = attempts.find((a) => a.status === 'captured');
    if (captured) {
      const capture = await captureGatewayPayment({
        gatewayOrderId: p.gateway_order_id as string,
        gatewayPaymentId: captured.id,
        method: captured.method,
        signatureOk: false, // reconciled via API poll, not a signed webhook
        capturedAmountPaise: captured.amount, // M5 cross-check
      });
      return capture.ok ? 'captured' : 'unknown';
    }
    if (attempts.some((a) => a.status === 'authorized')) result = 'unknown';
  }
  return result;
}

// /api/cron/expire-orders — runs 4 times a day (12:00, 16:00, 20:00 and
// 00:00 IST) from Supabase pg_cron + pg_net (supabase/2026-10-expire-orders-cron.sql,
// job `expire-orders-poll`), because the Vercel plan only runs crons daily.
// The daily entry in vercel.json (08:30 IST) is kept as a backstop. Covers menu orders and HIOC Ritual pass-sale orders
// (order_kind = 'coffee_pass') alike — both sit at status 'placed' until paid.
// After the café pass, a shop pass expires unpaid shop orders (returning their
// reserved Beanies) and sweeps shipped orders for deliveries; since this runs
// 4 times a day, including 00:00 IST, it is also the spec's nightly sweep. The
// shop pass is isolated (a failure never fails the café pass) and runs
// regardless of flags.shop, for money safety.
// Last, after the shop passes, it closes paid orders staff left open from a past
// day (lib/orders/overnightClose.ts, docs/OVERNIGHT-CLOSE-SPEC.md), isolated too.
// Protected by CRON_SECRET (Bearer). Fails CLOSED: if CRON_SECRET is unset the
// endpoint is disabled (401), so it can never be triggered publicly.
async function handle(request: Request) {
  const secret = process.env.CRON_SECRET;
  // S2: fail CLOSED — if CRON_SECRET is not configured, the endpoint is disabled
  // rather than runnable by anyone. It must be set (and matched) to run.
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return errorResponse(401, 'Unauthorized');
  }

  const admin = createAdminSupabaseClient();
  const cutoff = new Date(Date.now() - EXPIRE_AFTER_MIN * 60_000).toISOString();

  const { data: stale, error } = await admin
    .from('orders')
    .select('id, version')
    .eq('status', 'placed')
    .lt('created_at', cutoff);
  if (error) return errorResponse(500, 'Failed to query stale orders');

  let expired = 0;
  let recovered = 0;
  for (const o of stale ?? []) {
    const check = await reconcileWithGateway(admin, o.id as string);
    if (check === 'captured') {
      recovered++;
      continue;
    }
    if (check === 'unknown') continue;

    // Version-guarded so we never cancel one that just got captured/paid.
    const { data: updated } = await admin
      .from('orders')
      .update({
        status: 'cancelled',
        payment_status: 'unpaid',
        reject_reason: 'Payment not completed in time',
        version: (o.version as number) + 1,
      })
      .eq('id', o.id)
      .eq('version', o.version)
      .eq('status', 'placed')
      .select('id')
      .maybeSingle();
    if (!updated) continue;

    await admin.from('order_status_events').insert({
      order_id: o.id,
      from_status: 'placed',
      to_status: 'cancelled',
      actor_id: null,
      actor_role: 'system',
      reason: 'Auto-expired: payment not completed',
    });
    await reverseForOrder(o.id);
    await broadcastOrderEvent(o.id, 'cancelled');
    expired++;
  }

  let shop = { expired: 0, recovered: 0 };
  let shopDelivery = { checked: 0, delivered: 0 };
  try {
    shop = await expireStaleShopOrders(admin);
  } catch (e) {
    console.error('expire-orders: shop expiry pass failed', e);
  }
  try {
    shopDelivery = await sweepDeliveredShopOrders(admin);
  } catch (e) {
    console.error('expire-orders: shop delivery sweep failed', e);
  }

  let autoCompleted = 0;
  try {
    autoCompleted = (await closePaidOrdersLeftOpen(admin, new Date())).completed;
  } catch (e) {
    console.error('expire-orders: overnight close failed', e);
  }

  return NextResponse.json({ expired, recovered, shop, shop_delivery: shopDelivery, auto_completed: autoCompleted });
}

// GET — Vercel's daily backstop cron (vercel.json) and manual triggering
// (curl, an owner "run it now" button if one is ever added).
export async function GET(request: Request) {
  return handle(request);
}

// POST — what pg_cron's `net.http_post` actually issues (supabase/
// 2026-10-expire-orders-cron.sql's scheduled job). Without this export every
// tick 405s and nothing ever expires — GET alone was not enough.
export async function POST(request: Request) {
  return handle(request);
}
