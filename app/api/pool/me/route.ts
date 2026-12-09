import { NextResponse } from 'next/server';
import { getCounterActor } from '@/lib/api/auth';
import { createAdminSupabaseClient } from '@/lib/supabase-server';
import { errorResponse, parseJsonBody, unauthorized } from '@/lib/api/http';
import { istDateIso } from '@/lib/api/date';
import { isUuid } from '@/lib/api/constants';
import { buildPoolView, isPoolClosed, withdrawalLimitFor, checkAskInput } from '@/lib/payroll/pool';
import { loadPoolFacts, isPoolMissing } from '@/lib/payroll/poolServer';

export const dynamic = 'force-dynamic';

// Staff Pool, the staff side (docs/STAFF-POOL-SPEC.md): "My pool".
//
// AUTHORIZATION: a valid staff session or trusted counter PIN, nothing more
// (getCounterActor, same as app/api/leave). The person is ALWAYS the actor the
// server resolved: no id is ever read from the request, so nobody can read or
// ask for anyone else's pool.
//
// What leaves here is the person's own balance, history and requests, and
// "half a month's salary" as the amount that must stay. Never the salary itself.

const NOT_SET_UP = "My pool isn't set up yet. Ask the owner.";

/** Everything the screen shows, for the signed-in person only. */
async function myPool(userId: string) {
  const admin = createAdminSupabaseClient();
  const ctx = await loadPoolFacts(admin, { userId });
  if (!ctx.ready) return null;
  const today = istDateIso();
  const view = buildPoolView(ctx.facts, userId, `${today.slice(0, 7)}-01`, today);
  return {
    balanceInr: view.balanceInr,
    availableInr: view.availableInr,
    closed: view.closed,
    limit: view.limit,
    // The owner's note on a one-off amount is private and is NOT sent: staff
    // see the amount and date only.
    history: view.history.map(({ kind, date, amountInr }) => ({ kind, date, amountInr })),
    requests: view.requests,
    hasOpenRequest: view.requests.some((r) => r.status === 'requested'),
  };
}

export async function GET() {
  const account = await getCounterActor();
  if (!account) return unauthorized();
  try {
    const pool = await myPool(account.user.id);
    if (!pool) return errorResponse(503, NOT_SET_UP);
    return NextResponse.json(pool);
  } catch (err) {
    if (isPoolMissing(err)) return errorResponse(503, NOT_SET_UP);
    return errorResponse(500, 'Could not load your pool');
  }
}

// POST { amount_inr, emergency_type, explanation } — ask for an emergency withdrawal.
export async function POST(request: Request) {
  const account = await getCounterActor();
  if (!account) return unauthorized();
  const userId = account.user.id;

  const body = await parseJsonBody(request);
  if (!body) return errorResponse(400, 'Request body must be a JSON object');
  const input = checkAskInput(body);
  if (!input.ok) return errorResponse(400, input.error);

  const admin = createAdminSupabaseClient();
  let ctx;
  try {
    ctx = await loadPoolFacts(admin, { userId });
  } catch {
    return errorResponse(500, 'Could not check your pool');
  }
  if (!ctx.ready) return errorResponse(503, NOT_SET_UP);

  if (isPoolClosed(ctx.facts, userId)) {
    return errorResponse(409, 'Your pool is closed.');
  }
  if (ctx.facts.requests.some((r) => r.status === 'requested')) {
    return errorResponse(409, 'You already have a request waiting. Withdraw it first to ask again.');
  }

  // The limits are enforced here, not on the screen.
  const limit = withdrawalLimitFor(ctx.facts, userId, istDateIso());
  if (!limit.allowed) return errorResponse(409, limit.reason ?? 'You cannot ask right now.');
  if (input.value.amountInr > limit.limitInr) {
    return errorResponse(
      400,
      `You can ask for up to ₹${limit.limitInr.toLocaleString('en-IN')} right now.`,
    );
  }

  const { data, error } = await admin
    .from('staff_pool_requests')
    .insert({
      user_id: userId,
      amount_inr: input.value.amountInr,
      emergency_type: input.value.emergencyType,
      explanation: input.value.explanation,
    })
    .select('id, amount_inr, emergency_type, explanation, status, requested_at')
    .single();
  if (error) {
    if (isPoolMissing(error)) return errorResponse(503, NOT_SET_UP);
    // The one-waiting-request index lost a race to a second tap.
    if ((error as { code?: string }).code === '23505') {
      return errorResponse(409, 'You already have a request waiting.');
    }
    return errorResponse(500, 'Could not save your request.');
  }
  return NextResponse.json({ request: data });
}

// DELETE { id } — withdraw your own waiting request.
export async function DELETE(request: Request) {
  const account = await getCounterActor();
  if (!account) return unauthorized();

  const body = await parseJsonBody(request);
  if (!body) return errorResponse(400, 'Request body must be a JSON object');
  const id = typeof body.id === 'string' ? body.id : '';
  if (!isUuid(id)) return errorResponse(400, 'id is required.');

  const admin = createAdminSupabaseClient();
  // Scoped to the caller's own user_id: nobody withdraws anyone else's request.
  const { data, error } = await admin
    .from('staff_pool_requests')
    .update({ status: 'withdrawn' })
    .eq('id', id)
    .eq('user_id', account.user.id)
    .eq('status', 'requested')
    .select('id, status')
    .maybeSingle();
  if (error) {
    if (isPoolMissing(error)) return errorResponse(503, NOT_SET_UP);
    return errorResponse(500, 'Could not withdraw the request.');
  }
  if (!data) return errorResponse(404, 'No waiting request found.');
  return NextResponse.json({ request: data });
}
