import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBER, OTHER, REQ, newDb, makeAdmin, seedEmployment, seedRequest, seedTwoYears, type PoolDb } from './stubs/poolDb';

// /api/owner/payroll/pool — owner only; approve re-checks the limit, a closed
// pool and the request's status; a missing table says which SQL file to run.

let db: PoolDb = newDb();
let owner: { id: string } | null = { id: 'owner-1' };

vi.mock('@/lib/supabase-server', () => ({ createAdminSupabaseClient: () => makeAdmin(db) }));
vi.mock('@/lib/api/auth', () => ({ getOwnerUser: () => Promise.resolve(owner) }));
vi.mock('@/lib/staff/displayName', () => ({
  getStaffDisplayNames: (_a: unknown, ids: string[]) => Promise.resolve(new Map(ids.map((i) => [i, `Name ${i.slice(0, 2)}`]))),
}));

const { GET, POST } = await import('@/app/api/owner/payroll/pool/route');

const post = (body: unknown) =>
  POST(new Request('http://t/api/owner/payroll/pool', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const err = async (res: Response) => (await res.json()).error as string;

beforeEach(() => {
  db = newDb();
  owner = { id: 'owner-1' };
  db.tables.profiles = [
    { id: MEMBER, role: 'staff' },
    { id: OTHER, role: 'customer' },
  ];
  seedEmployment(db, MEMBER);
  seedTwoYears(db, MEMBER); // balance ₹12,000, limit ₹3,000
});

describe('owner pool route — access', () => {
  it('403s a non-owner on every method and writes nothing', async () => {
    owner = null;
    expect((await GET(new Request('http://t/api/owner/payroll/pool'))).status).toBe(403);
    expect((await post({ action: 'set_monthly', user_id: MEMBER, monthly_inr: 500 })).status).toBe(403);
    expect((await post({ action: 'approve', id: REQ })).status).toBe(403);
    expect(db.writes).toEqual([]);
  });

  it('503s with the SQL instruction when the tables are missing', async () => {
    db.tableErrors.staff_pool_settings = { code: 'PGRST205', message: 'Could not find the table' };
    const res = await post({ action: 'set_monthly', user_id: MEMBER, monthly_inr: 500 });
    expect(res.status).toBe(503);
    expect(await err(res)).toBe('Run supabase/2026-12-staff-pool.sql on Hioc India first.');
    db.tableErrors.staff_pool_requests = { code: '42P01', message: 'relation does not exist' };
    expect((await GET(new Request('http://t/api/owner/payroll/pool'))).status).toBe(503);
  });
});

describe('owner pool route — GET', () => {
  it('lists each person with balance and limit, and the waiting requests', async () => {
    seedRequest(db);
    const res = await GET(new Request('http://t/api/owner/payroll/pool?month=2026-12'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const me = body.people.find((p: { user_id: string }) => p.user_id === MEMBER);
    expect(me.balanceInr).toBe(12_000);
    expect(me.limit).toMatchObject({ allowed: true, limitInr: 3000, halfSalaryInr: 9000 });
    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]).toMatchObject({ id: REQ, amountInr: 2000, balanceInr: 12_000 });
  });
});

describe('owner pool route — set_monthly', () => {
  it('upserts on (user_id, effective_from) for the chosen month', async () => {
    const res = await post({ action: 'set_monthly', user_id: MEMBER, month: '2027-01', monthly_inr: 800 });
    expect(res.status).toBe(200);
    expect(db.tables.staff_pool_settings).toEqual([
      expect.objectContaining({ user_id: MEMBER, monthly_inr: 800, effective_from: '2027-01-01', created_by: 'owner-1' }),
    ]);
    await post({ action: 'set_monthly', user_id: MEMBER, month: '2027-01', monthly_inr: 900 });
    expect(db.tables.staff_pool_settings).toHaveLength(1);
    expect(db.tables.staff_pool_settings[0].monthly_inr).toBe(900);
  });

  it.each([-1, 10_001, 1.5, '500', null])('rejects monthly amount %s', async (monthly_inr) => {
    expect((await post({ action: 'set_monthly', user_id: MEMBER, monthly_inr })).status).toBe(400);
    expect(db.writes).toEqual([]);
  });

  it('defaults to the current month and rejects a bad month or person', async () => {
    await post({ action: 'set_monthly', user_id: MEMBER, monthly_inr: 0 });
    expect(String(db.tables.staff_pool_settings[0].effective_from)).toMatch(/^\d{4}-\d{2}-01$/);
    expect((await post({ action: 'set_monthly', user_id: MEMBER, month: '2026-13', monthly_inr: 1 })).status).toBe(400);
    expect((await post({ action: 'set_monthly', user_id: OTHER, monthly_inr: 1 })).status).toBe(404);
    expect((await post({ action: 'set_monthly', user_id: 'x', monthly_inr: 1 })).status).toBe(400);
  });
});

describe('owner pool route — one-off entries', () => {
  it('adds a one-off with a trimmed note and refuses a missing note, bad amount, future date', async () => {
    const ok = await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 5000, note: ' starting balance ' });
    expect(ok.status).toBe(200);
    expect(db.tables.staff_pool_entries[0]).toMatchObject({ amount_inr: 5000, note: 'starting balance', created_by: 'owner-1' });
    expect((await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 5000, note: ' ' })).status).toBe(400);
    expect((await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 0, note: 'x' })).status).toBe(400);
    expect((await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 100_001, note: 'x' })).status).toBe(400);
    expect((await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 5, note: 'x', given_on: '2999-01-01' })).status).toBe(400);
  });

  it('refuses a one-off on a closed pool', async () => {
    (db.tables.payroll_run_lines.find((l) => l.run_id === 'run-11-23') as Record<string, unknown>).pool_ff = true;
    expect((await post({ action: 'add_entry', user_id: MEMBER, amount_inr: 5, note: 'x' })).status).toBe(409);
  });

  it('removes (soft) a one-off, but not when that leaves less than is approved', async () => {
    db.tables.staff_pool_entries = [
      { id: OTHER, user_id: MEMBER, amount_inr: 11_000, given_on: '2026-01-01', note: 'start', removed_at: null },
    ];
    // balance 23,000; approved 12,000 -> removing 11,000 leaves 12,000 >= 12,000 is allowed
    seedRequest(db, { status: 'approved', amount_inr: 12_000, decided_at: '2026-12-02T00:00:00Z' });
    expect((await post({ action: 'remove_entry', id: OTHER })).status).toBe(200);
    expect(db.tables.staff_pool_entries[0]).toMatchObject({ removed_by: 'owner-1' });
    expect(typeof db.tables.staff_pool_entries[0].removed_at).toBe('string');

    // Now put one back and raise the approved amount so removal would cross it.
    db.tables.staff_pool_entries = [
      { id: OTHER, user_id: MEMBER, amount_inr: 11_000, given_on: '2026-01-01', note: 'start', removed_at: null },
    ];
    db.tables.staff_pool_requests[0].amount_inr = 12_001;
    expect((await post({ action: 'remove_entry', id: OTHER })).status).toBe(409);
    expect(db.tables.staff_pool_entries[0].removed_at).toBeNull();
  });
});

describe('owner pool route — approve and decline', () => {
  it('approves a request inside the limit and records who and when', async () => {
    seedRequest(db, { amount_inr: 3000 });
    const res = await post({ action: 'approve', id: REQ, note: 'take care' });
    expect(res.status).toBe(200);
    expect(db.tables.staff_pool_requests[0]).toMatchObject({ status: 'approved', decided_by: 'owner-1', decision_note: 'take care' });
    expect(typeof db.tables.staff_pool_requests[0].decided_at).toBe('string');
  });

  it('refuses an amount over the limit (re-checked now), changing nothing', async () => {
    seedRequest(db, { amount_inr: 3001 });
    const res = await post({ action: 'approve', id: REQ });
    expect(res.status).toBe(409);
    expect(await err(res)).toMatch(/limit is now ₹3,000/);
    expect(db.tables.staff_pool_requests[0].status).toBe('requested');
  });

  it('refuses when the salary rose since they asked (limit fell)', async () => {
    seedRequest(db, { amount_inr: 3000 });
    db.tables.staff_employment[0].monthly_salary_inr = 20_000; // must stay ₹10,000 -> limit ₹2,000
    expect((await post({ action: 'approve', id: REQ })).status).toBe(409);
  });

  it('refuses on a closed pool', async () => {
    seedRequest(db, { amount_inr: 100 });
    (db.tables.payroll_run_lines.find((l) => l.run_id === 'run-11-23') as Record<string, unknown>).pool_ff = true;
    const res = await post({ action: 'approve', id: REQ });
    expect(res.status).toBe(409);
    expect(await err(res)).toMatch(/closed/);
  });

  it.each(['approved', 'declined', 'withdrawn'])('refuses a request that is already %s', async (status) => {
    seedRequest(db, { amount_inr: 100, status, decided_at: '2026-12-02T00:00:00Z' });
    expect((await post({ action: 'approve', id: REQ })).status).toBe(409);
    expect((await post({ action: 'decline', id: REQ })).status).toBe(409);
  });

  it('refuses within 6 months of the last approved withdrawal, naming the date', async () => {
    seedRequest(db, { amount_inr: 100 });
    seedRequest(db, { id: OTHER, status: 'approved', amount_inr: 100, decided_at: new Date(Date.now() - 30 * 86_400_000).toISOString(), paid_run_id: 'run-11-23' });
    const res = await post({ action: 'approve', id: REQ });
    expect(res.status).toBe(409);
    expect(await err(res)).toMatch(/You can ask from \d+ \w+ \d{4}/);
  });

  it('refuses for someone with under 6 months of service', async () => {
    seedRequest(db, { amount_inr: 100 });
    db.tables.staff_employment[0].effective_from = new Date().toISOString().slice(0, 10);
    const res = await post({ action: 'approve', id: REQ });
    expect(res.status).toBe(409);
    expect(await err(res)).toMatch(/Available after 6 months of work/);
  });

  it('404s an unknown request and 400s a bad id', async () => {
    expect((await post({ action: 'approve', id: REQ })).status).toBe(404);
    expect((await post({ action: 'approve', id: 'nope' })).status).toBe(400);
    expect((await post({ action: 'dance' })).status).toBe(400);
  });

  it('declines with a note, which is capped at 200 characters', async () => {
    seedRequest(db);
    expect((await post({ action: 'decline', id: REQ, note: 'x'.repeat(201) })).status).toBe(400);
    expect((await post({ action: 'decline', id: REQ, note: 'not this time' })).status).toBe(200);
    expect(db.tables.staff_pool_requests[0]).toMatchObject({ status: 'declined', decision_note: 'not this time' });
  });
});
