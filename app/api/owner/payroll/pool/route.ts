import { NextResponse } from 'next/server';
import { getOwnerUser } from '@/lib/api/auth';
import { createAdminSupabaseClient } from '@/lib/supabase-server';
import { errorResponse, parseJsonBody } from '@/lib/api/http';
import { istDateIso } from '@/lib/api/date';
import { isUuid } from '@/lib/api/constants';
import { getStaffDisplayNames } from '@/lib/staff/displayName';
import {
  POOL_MAX_AMOUNT_INR,
  POOL_MAX_MONTHLY_INR,
  buildPoolView,
  canRemoveEntry,
  isPoolClosed,
  poolBalanceInr,
  withdrawalLimitFor,
  type PoolFacts,
} from '@/lib/payroll/pool';
import { POOL_MISSING_TABLE, isPoolMissing, loadPoolFacts } from '@/lib/payroll/poolServer';

export const dynamic = 'force-dynamic';

// Staff Pool (docs/STAFF-POOL-SPEC.md). OWNER ONLY, checked on every method:
// the owner sets each person's monthly amount, adds one-off amounts, and
// approves or declines emergency withdrawals. The limits are checked here again
// at approval (the balance or salary may have changed since the request), and
// the owner cannot go past them.

const MIN_DATE = '2024-01-01';

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function readError(err: unknown) {
  if (isPoolMissing(err)) return errorResponse(503, POOL_MISSING_TABLE);
  return errorResponse(500, 'Could not load the staff pool.');
}

function writeError(error: { code?: string } | null, what: string) {
  if (isPoolMissing(error)) return errorResponse(503, POOL_MISSING_TABLE);
  console.error(`${what} failed`, error?.code);
  return errorResponse(500, `Could not ${what}.`);
}

/** The person's pool facts, or an error response when the pool cannot be read. */
async function factsFor(admin: ReturnType<typeof createAdminSupabaseClient>, userId: string) {
  try {
    const ctx = await loadPoolFacts(admin, { userId });
    if (!ctx.ready) return { error: errorResponse(503, POOL_MISSING_TABLE) };
    return { facts: ctx.facts };
  } catch (err) {
    return { error: readError(err) };
  }
}

// GET ?month=2026-12 — every person's pool, and the requests waiting.
export async function GET(request: Request) {
  const owner = await getOwnerUser();
  if (!owner) return errorResponse(403, 'Owner access required');

  const url = new URL(request.url);
  const today = istDateIso();
  const month = url.searchParams.get('month') ?? today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return errorResponse(400, 'month must look like 2026-12');

  const admin = createAdminSupabaseClient();
  let ctx;
  try {
    ctx = await loadPoolFacts(admin);
  } catch (err) {
    return readError(err);
  }
  if (!ctx.ready) return errorResponse(503, POOL_MISSING_TABLE);

  const { data: profiles, error: profileErr } = await admin
    .from('profiles')
    .select('id, role')
    .in('role', ['staff', 'manager', 'owner']);
  if (profileErr) return errorResponse(500, 'Could not load the staff list.');
  const people = (profiles ?? []) as { id: string; role: string }[];
  const names = await getStaffDisplayNames(
    admin,
    people.map((p) => p.id),
  );

  const facts = ctx.facts;
  const rows = people
    .map((p) => ({
      user_id: p.id,
      name: names.get(p.id) ?? 'Unknown staff',
      role: p.role,
      ...buildPoolView(facts, p.id, `${month}-01`, today),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const pending = facts.requests
    .filter((r) => r.status === 'requested')
    .sort((a, b) => a.requested_at.localeCompare(b.requested_at))
    .map((r) => ({
      id: r.id,
      user_id: r.user_id,
      name: names.get(r.user_id) ?? 'Unknown staff',
      amountInr: r.amount_inr,
      emergencyType: r.emergency_type,
      explanation: r.explanation,
      requestedAt: r.requested_at,
      balanceInr: poolBalanceInr(facts, r.user_id),
      limit: withdrawalLimitFor(facts, r.user_id, today, r.id),
      closed: isPoolClosed(facts, r.user_id),
    }));

  return NextResponse.json({
    month,
    people: rows,
    pending,
    totalBalanceInr: rows.reduce((s, r) => s + r.balanceInr, 0),
  });
}

async function personExists(admin: ReturnType<typeof createAdminSupabaseClient>, userId: string) {
  const { data, error } = await admin.from('profiles').select('id, role').eq('id', userId).maybeSingle();
  if (error) return { error: errorResponse(500, 'Could not check that person.') };
  const role = (data as { role?: string } | null)?.role;
  if (!data || !role || !['staff', 'manager', 'owner'].includes(role)) {
    return { error: errorResponse(404, "That person isn't on the staff list.") };
  }
  return {};
}

function noteOf(body: Record<string, unknown>, max: number, required: boolean) {
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
    return { error: errorResponse(400, 'Note must be text.') };
  }
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (required && !note) return { error: errorResponse(400, 'Add a short note, for example "starting balance".') };
  if (note.length > max) return { error: errorResponse(400, `Note can be at most ${max} characters.`) };
  return { note };
}

// POST { action, ... }
//   set_monthly  { user_id, month: '2026-12', monthly_inr }
//   add_entry    { user_id, amount_inr, given_on?, note }
//   remove_entry { id }
//   approve      { id, note? }
//   decline      { id, note? }
export async function POST(request: Request) {
  const owner = await getOwnerUser();
  if (!owner) return errorResponse(403, 'Owner access required');

  const body = await parseJsonBody(request);
  if (!body) return errorResponse(400, 'Request body must be a JSON object');
  const action = typeof body.action === 'string' ? body.action : '';
  const admin = createAdminSupabaseClient();

  if (action === 'set_monthly') {
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!isUuid(userId)) return errorResponse(400, 'user_id is required.');
    const amount = body.monthly_inr;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0 || amount > POOL_MAX_MONTHLY_INR) {
      return errorResponse(400, 'The monthly amount must be whole rupees from ₹0 to ₹10,000.');
    }
    const month = typeof body.month === 'string' ? body.month : istDateIso().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return errorResponse(400, 'month must look like 2026-12');
    const effectiveFrom = `${month}-01`;
    if (effectiveFrom < MIN_DATE) return errorResponse(400, 'That month is too far back.');

    const who = await personExists(admin, userId);
    if (who.error) return who.error;

    const { data, error } = await admin
      .from('staff_pool_settings')
      .upsert(
        { user_id: userId, monthly_inr: amount, effective_from: effectiveFrom, created_by: owner.id },
        { onConflict: 'user_id,effective_from' },
      )
      .select('id, user_id, monthly_inr, effective_from')
      .single();
    if (error) return writeError(error, 'save the monthly amount');
    return NextResponse.json({ setting: data });
  }

  if (action === 'add_entry') {
    const userId = typeof body.user_id === 'string' ? body.user_id : '';
    if (!isUuid(userId)) return errorResponse(400, 'user_id is required.');
    const amount = body.amount_inr;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > POOL_MAX_AMOUNT_INR) {
      return errorResponse(400, 'Amount must be whole rupees from ₹1 to ₹1,00,000.');
    }
    const givenOn = typeof body.given_on === 'string' ? body.given_on : istDateIso();
    if (!isRealDate(givenOn)) return errorResponse(400, 'Date must look like 2026-12-08.');
    if (givenOn > istDateIso()) return errorResponse(400, 'The date cannot be in the future.');
    if (givenOn < MIN_DATE) return errorResponse(400, 'That date is too far back.');
    const n = noteOf(body, 200, true);
    if (n.error) return n.error;

    const who = await personExists(admin, userId);
    if (who.error) return who.error;
    const f = await factsFor(admin, userId);
    if (f.error) return f.error;
    if (isPoolClosed(f.facts, userId)) {
      return errorResponse(409, "This person's pool is closed (full & final). Reverse that month to reopen it.");
    }

    const { data, error } = await admin
      .from('staff_pool_entries')
      .insert({ user_id: userId, amount_inr: amount, given_on: givenOn, note: n.note, created_by: owner.id })
      .select('id, user_id, amount_inr, given_on, note')
      .single();
    if (error) return writeError(error, 'save the amount');
    return NextResponse.json({ entry: data });
  }

  const id = typeof body.id === 'string' ? body.id : '';
  if (action === 'remove_entry' || action === 'approve' || action === 'decline') {
    if (!isUuid(id)) return errorResponse(400, 'id is required.');
  } else {
    return errorResponse(400, 'Unknown action.');
  }

  if (action === 'remove_entry') {
    const { data: row, error: readErr } = await admin
      .from('staff_pool_entries')
      .select('id, user_id, amount_inr, removed_at')
      .eq('id', id)
      .maybeSingle();
    if (readErr) return writeError(readErr, 'load the amount');
    const entry = row as { id: string; user_id: string; amount_inr: number; removed_at: string | null } | null;
    if (!entry || entry.removed_at) return errorResponse(404, 'That amount was not found.');

    const f = await factsFor(admin, entry.user_id);
    if (f.error) return f.error;
    if (isPoolClosed(f.facts, entry.user_id)) {
      return errorResponse(409, "This person's pool is closed (full & final). Reverse that month to reopen it.");
    }
    if (!canRemoveEntry(f.facts, entry.user_id, entry.amount_inr)) {
      return errorResponse(409, 'Removing this would leave less in the pool than is already approved to pay out.');
    }
    const { data: updated, error: updErr } = await admin
      .from('staff_pool_entries')
      .update({ removed_at: new Date().toISOString(), removed_by: owner.id })
      .eq('id', id)
      .is('removed_at', null)
      .select('id')
      .maybeSingle();
    if (updErr) return writeError(updErr, 'remove the amount');
    if (!updated) return errorResponse(404, 'That amount was not found.');
    return NextResponse.json({ removed: true, id });
  }

  // approve / decline: both start from a request still waiting.
  const n = noteOf(body, 200, false);
  if (n.error) return n.error;
  const { data: reqRow, error: reqErr } = await admin
    .from('staff_pool_requests')
    .select('id, user_id, amount_inr, status')
    .eq('id', id)
    .maybeSingle();
  if (reqErr) return writeError(reqErr, 'load the request');
  const req = reqRow as { id: string; user_id: string; amount_inr: number; status: string } | null;
  if (!req) return errorResponse(404, 'That request was not found.');
  if (req.status !== 'requested') {
    return errorResponse(409, 'That request has already been decided or withdrawn.');
  }

  if (action === 'approve') {
    const f = await factsFor(admin, req.user_id);
    if (f.error) return f.error;
    const facts: PoolFacts = f.facts;
    if (isPoolClosed(facts, req.user_id)) {
      return errorResponse(409, "This person's pool is closed (full & final), so nothing can be approved.");
    }
    // The same rule the staff screen used, worked out again now.
    const limit = withdrawalLimitFor(facts, req.user_id, istDateIso(), req.id);
    if (!limit.allowed) return errorResponse(409, limit.reason ?? 'This cannot be approved right now.');
    if (req.amount_inr > limit.limitInr) {
      return errorResponse(
        409,
        `The limit is now ₹${limit.limitInr.toLocaleString('en-IN')}, less than the ₹${req.amount_inr.toLocaleString('en-IN')} asked for. Decline it and ask them to request again, or give a salary advance.`,
      );
    }
  }

  const { data: decided, error: decErr } = await admin
    .from('staff_pool_requests')
    .update({
      status: action === 'approve' ? 'approved' : 'declined',
      decided_by: owner.id,
      decided_at: new Date().toISOString(),
      decision_note: n.note,
    })
    .eq('id', id)
    .eq('status', 'requested')
    .select('id, user_id, amount_inr, status, decided_at, decision_note')
    .maybeSingle();
  if (decErr) return writeError(decErr, action === 'approve' ? 'approve the request' : 'decline the request');
  if (!decided) return errorResponse(409, 'That request has already been decided or withdrawn.');
  return NextResponse.json({ request: decided });
}
