// A tiny in-memory stand-in for the Supabase admin client, enough for the Staff
// Pool routes and the payroll route: eq / is-null / in filters, select, insert,
// update, upsert and delete. Rows live in `db.tables`; every write is logged.

export type Row = Record<string, unknown>;
type PgError = { code?: string; message?: string };

export interface PoolDb {
  tables: Record<string, Row[]>;
  /** Tables that answer every call with this error (e.g. PGRST205, SQL not applied). */
  tableErrors: Record<string, PgError>;
  /** Writes (op, table, payload, filters) in order. */
  writes: { op: string; table: string; payload?: unknown; filters: Row }[];
  /** Make an update on this table fail. */
  updateErrors: Record<string, PgError>;
  seq: number;
  /** Runs just before a write is applied; lets a test play a racing request. */
  hook?: (op: string, table: string) => void;
}

export function newDb(): PoolDb {
  return { tables: {}, tableErrors: {}, writes: [], updateErrors: {}, seq: 0 };
}

export function makeAdmin(db: PoolDb) {
  return {
    from: (table: string) => {
      let op = 'select';
      let payload: unknown;
      let upsertOn = '';
      const filters: Row = {};
      const isNull: string[] = [];
      let inF: { col: string; vals: unknown[] } | null = null;
      let orConds: ((r: Row) => boolean)[] | null = null;
      const chain: Record<string, unknown> = {};
      const rows = () => (db.tables[table] ??= []);
      const hit = () =>
        rows().filter(
          (r) =>
            Object.entries(filters).every(([k, v]) => r[k] === v) &&
            isNull.every((k) => r[k] === null || r[k] === undefined) &&
            (!inF || inF.vals.includes(r[inF.col])) &&
            (!orConds || orConds.some((c) => c(r))),
        );
      const result = (single: boolean) => {
        const err = db.tableErrors[table];
        if (err) return { data: null, error: err };
        if (op === 'select') return { data: single ? (hit()[0] ?? null) : hit(), error: null };
        db.hook?.(op, table);
        db.writes.push({ op, table, payload, filters: { ...filters } });
        if (op === 'insert') {
          const row = { id: `${table}-${++db.seq}`, ...(payload as Row) };
          rows().push(row);
          return { data: single ? row : [row], error: null };
        }
        if (op === 'upsert') {
          const p = payload as Row;
          const keys = upsertOn.split(',');
          const existing = rows().find((r) => keys.every((k) => r[k] === p[k]));
          const row = existing ? Object.assign(existing, p) : { id: `${table}-${++db.seq}`, ...p };
          if (!existing) rows().push(row);
          return { data: single ? row : [row], error: null };
        }
        if (op === 'update') {
          const uerr = db.updateErrors[table];
          if (uerr) return { data: null, error: uerr };
          const matched = hit();
          for (const r of matched) Object.assign(r, payload as Row);
          return { data: single ? (matched[0] ?? null) : matched, error: null };
        }
        if (op === 'delete') {
          const matched = new Set(hit());
          db.tables[table] = rows().filter((r) => !matched.has(r));
          return { data: null, error: null };
        }
        return { data: null, error: null };
      };
      Object.assign(chain, {
        select: () => chain,
        insert: (p: unknown) => ((op = 'insert'), (payload = p), chain),
        upsert: (p: unknown, o?: { onConflict?: string }) => (
          (op = 'upsert'), (payload = p), (upsertOn = o?.onConflict ?? 'id'), chain
        ),
        update: (p: unknown) => ((op = 'update'), (payload = p), chain),
        delete: () => ((op = 'delete'), chain),
        eq: (c: string, v: unknown) => ((filters[c] = v), chain),
        in: (c: string, v: unknown[]) => ((inF = { col: c, vals: v }), chain),
        is: (c: string, v: unknown) => (v === null && isNull.push(c), chain),
        // Only `col.is.null` and `col.in.(a,b)` parts are understood; any other
        // filter string is ignored, as before.
        or: (expr: string) => {
          const parts = expr.split(/,(?![^(]*\))/);
          const conds = parts.map((p) => {
            const isN = /^(\w+)\.is\.null$/.exec(p);
            if (isN) return (r: Row) => r[isN[1]] === null || r[isN[1]] === undefined;
            const inM = /^(\w+)\.in\.\((.*)\)$/.exec(p);
            if (inM) return (r: Row) => inM[2].split(',').includes(String(r[inM[1]]));
            return null;
          });
          if (conds.every(Boolean)) orConds = conds as ((r: Row) => boolean)[];
          return chain;
        },
        order: () => chain,
        range: () => chain,
        gt: () => chain,
        gte: () => chain,
        lte: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve(result(true)),
        single: () => Promise.resolve(result(true)),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(result(false)).then(resolve, reject),
      });
      return chain;
    },
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────────

export const MEMBER = '11111111-1111-4111-8111-111111111111';
export const OTHER = '22222222-2222-4222-8222-222222222222';
export const REQ = '33333333-3333-4333-8333-333333333333';

/** 24 finalized months of ₹500 from 2024-01 (balance ₹12,000) for `userId`. */
export function seedTwoYears(db: PoolDb, userId: string) {
  for (let i = 0; i < 24; i++) {
    const y = 2024 + Math.floor(i / 12);
    const m = String((i % 12) + 1).padStart(2, '0');
    const id = `run-${userId.slice(0, 2)}-${i}`;
    (db.tables.payroll_runs ??= []).push({
      id,
      user_id: userId,
      status: 'finalized',
      period_start: `${y}-${m}-01`,
      period_end: `${y}-${m}-28`,
    });
    (db.tables.payroll_run_lines ??= []).push({
      run_id: id,
      user_id: userId,
      pool_added_inr: 500,
      pool_paid_inr: 0,
      pool_ff: false,
    });
  }
}

export function seedEmployment(db: PoolDb, userId: string, from = '2024-01-01', salary = 18_000) {
  (db.tables.staff_employment ??= []).push({
    id: `emp-${userId.slice(0, 2)}`,
    user_id: userId,
    effective_from: from,
    effective_to: null,
    monthly_salary_inr: salary,
  });
}

export function seedRequest(db: PoolDb, over: Row = {}) {
  (db.tables.staff_pool_requests ??= []).push({
    id: REQ,
    user_id: MEMBER,
    amount_inr: 2000,
    emergency_type: 'medical',
    explanation: 'Hospital bill for my father',
    status: 'requested',
    requested_at: '2026-12-01T05:00:00Z',
    decided_at: null,
    decision_note: '',
    paid_run_id: null,
    ...over,
  });
}
