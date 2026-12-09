import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBER, OTHER, REQ, newDb, makeAdmin, seedEmployment, seedRequest, seedTwoYears, type PoolDb } from './stubs/poolDb';

// /api/pool/me — the staff side. The person is ALWAYS the signed-in actor:
// nothing in the request can name someone else.

let db: PoolDb = newDb();
let actor: { user: { id: string }; role: string; via: string } | null = null;

vi.mock('@/lib/supabase-server', () => ({ createAdminSupabaseClient: () => makeAdmin(db) }));
vi.mock('@/lib/api/auth', () => ({ getCounterActor: () => Promise.resolve(actor) }));

const { GET, POST, DELETE } = await import('@/app/api/pool/me/route');

const call = (fn: (r: Request) => Promise<Response>, body: unknown) =>
  fn(new Request('http://t/api/pool/me', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const ask = { amount_inr: 3000, emergency_type: 'medical', explanation: 'Hospital bill for my father' };
const err = async (res: Response) => (await res.json()).error as string;

beforeEach(() => {
  db = newDb();
  actor = { user: { id: MEMBER }, role: 'staff', via: 'session' };
  seedEmployment(db, MEMBER);
  seedTwoYears(db, MEMBER);
  // Someone else's pool, requests and salary, none of which may leak.
  seedEmployment(db, OTHER, '2023-01-01', 99_999);
  seedTwoYears(db, OTHER);
  (db.tables.staff_pool_entries ??= []).push({ id: 'e-other', user_id: OTHER, amount_inr: 7777, given_on: '2026-01-01', note: 'secret bonus', removed_at: null });
});

describe('/api/pool/me', () => {
  it('401s without a signed-in actor', async () => {
    actor = null;
    expect((await GET()).status).toBe(401);
    expect((await call(POST, ask)).status).toBe(401);
    expect((await call(DELETE, { id: REQ })).status).toBe(401);
    expect(db.writes).toEqual([]);
  });

  it('GET returns only the actor’s own pool, with no salary figure', async () => {
    seedRequest(db, { user_id: OTHER, id: '44444444-4444-4444-8444-444444444444' });
    const res = await GET();
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.clone().json());
    const body = await res.json();
    expect(body.balanceInr).toBe(12_000);
    expect(body.limit).toMatchObject({ allowed: true, limitInr: 3000, halfSalaryInr: 9000 });
    expect(body.requests).toEqual([]);
    expect(text).not.toContain('secret bonus');
    expect(text).not.toContain('99999');
    expect(text).not.toContain('monthly_salary');
    expect(text).not.toContain(OTHER);
  });

  it('GET shows a one-off addition as amount and date only, never the owner’s note', async () => {
    db.tables.staff_pool_entries.push({ id: 'e-me', user_id: MEMBER, amount_inr: 4321, given_on: '2026-02-03', note: 'private owner note', removed_at: null });
    const body = await (await GET()).json();
    const oneOff = body.history.find((h: { kind: string }) => h.kind === 'oneoff');
    expect(oneOff).toEqual({ kind: 'oneoff', date: '2026-02-03', amountInr: 4321 });
    expect(JSON.stringify(body)).not.toContain('private owner note');
    expect(body.history.every((h: object) => !('note' in h))).toBe(true);
  });

  it('POST files the request for the actor and ignores any user_id in the body', async () => {
    const res = await call(POST, { ...ask, user_id: OTHER, userId: OTHER });
    expect(res.status).toBe(200);
    const rows = db.tables.staff_pool_requests;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: MEMBER, amount_inr: 3000, emergency_type: 'medical' });
    expect(rows[0].status).toBeUndefined(); // the table default ('requested') applies
  });

  it('POST refuses an amount over the limit, a bad type and a short explanation', async () => {
    const over = await call(POST, { ...ask, amount_inr: 3001 });
    expect(over.status).toBe(400);
    expect(await err(over)).toMatch(/up to ₹3,000/);
    expect((await call(POST, { ...ask, emergency_type: 'x' })).status).toBe(400);
    expect((await call(POST, { ...ask, explanation: 'short' })).status).toBe(400);
    expect(db.tables.staff_pool_requests ?? []).toEqual([]);
  });

  it('POST refuses before 6 months of service, naming the date', async () => {
    db.tables.staff_employment.find((e) => e.user_id === MEMBER)!.effective_from = new Date().toISOString().slice(0, 10);
    const res = await call(POST, ask);
    expect(res.status).toBe(409);
    expect(await err(res)).toMatch(/Available after 6 months of work, from /);
  });

  it('POST refuses a second waiting request and a closed pool', async () => {
    seedRequest(db);
    expect((await call(POST, ask)).status).toBe(409);
    db.tables.staff_pool_requests = [];
    (db.tables.payroll_run_lines.find((l) => l.run_id === 'run-11-23') as Record<string, unknown>).pool_ff = true;
    expect((await call(POST, ask)).status).toBe(409);
  });

  it('503s when the pool tables are missing', async () => {
    db.tableErrors.staff_pool_settings = { code: 'PGRST205', message: 'Could not find the table' };
    expect((await GET()).status).toBe(503);
    expect((await call(POST, ask)).status).toBe(503);
  });

  it('DELETE withdraws only the actor’s own waiting request', async () => {
    seedRequest(db);
    seedRequest(db, { id: '55555555-5555-4555-8555-555555555555', user_id: OTHER });
    const res = await call(DELETE, { id: '55555555-5555-4555-8555-555555555555' });
    expect(res.status).toBe(404); // someone else's
    expect(db.tables.staff_pool_requests[1].status).toBe('requested');
    const mine = await call(DELETE, { id: REQ });
    expect(mine.status).toBe(200);
    expect(db.tables.staff_pool_requests[0].status).toBe('withdrawn');
    expect(db.writes.every((w) => w.filters.user_id === MEMBER)).toBe(true);
    expect((await call(DELETE, { id: REQ })).status).toBe(404); // no longer waiting
  });
});
