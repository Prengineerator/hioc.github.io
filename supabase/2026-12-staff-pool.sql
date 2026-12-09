-- ===========================================================================
-- Staff Pool: a monthly amount the café sets aside for each staff member.
--
-- The owner sets a monthly Rs amount per person. It is the café's money, on
-- top of salary. Each time that person's payroll month is finalized, the amount
-- is added to their own pool balance. Staff can ask for an emergency withdrawal
-- (the owner approves; it is paid with that month's salary). At full & final
-- (F&F) the whole balance is paid out and the pool closes.
-- Spec: docs/STAFF-POOL-SPEC.md (owner approved 2026-12-09).
--
-- BALANCE (worked out by the code, never stored):
--   sum(pool_added_inr over finalized runs)
--   + sum(live one-off entries, removed_at is null)
--   - sum(pool_paid_inr over finalized runs)
--
-- Adds:
--   * staff_pool_settings — the monthly amount, effective-dated, one row per
--     (person, month). The amount for a month is the row with the greatest
--     effective_from on or before that month's first day. A change writes a new
--     row; re-setting the same month replaces it through the app's upsert on
--     the unique key (the one allowed update).
--       user_id         who (restrict: cannot be deleted from auth by accident)
--       monthly_inr     whole rupees, 0 to 10000 (0 = not in the pool)
--       effective_from  first day of a month
--       created_by / created_at
--   * staff_pool_entries — one-off additions by the owner (starting balance,
--     bonus).
--       user_id, amount_inr (1 to 100000), given_on (IST date; the API refuses
--       future dates), note (required, 1 to 200 characters),
--       created_by / created_at,
--       removed_at / removed_by  soft delete; removed_by only with removed_at.
--     plus a partial index on (user_id) for live entries.
--   * staff_pool_requests — emergency withdrawal requests.
--       user_id, amount_inr (1 to 100000),
--       emergency_type  medical | family | accident | other
--       explanation     10 to 300 characters
--       status          requested | approved | declined | withdrawn
--       requested_at, decided_by, decided_at (required once approved or
--       declined), decision_note (up to 200 characters),
--       paid_run_id     the payroll run that paid it (approved only).
--     At most one 'requested' per person (partial unique index).
--     "Paid" is DERIVED: paid_run_id points at a payroll_runs row whose status
--     is 'finalized'. Reversing the run makes it unpaid again; finalizing again
--     sets paid_run_id to the new run.
--   * payroll_run_lines.pool_added_inr — pool amount added in that line.
--     payroll_run_lines.pool_paid_inr  — withdrawal or F&F payout paid in it.
--     payroll_run_lines.pool_ff        — true when the line was the person's
--       F&F pool payout; the pool is closed while a finalized line with
--       pool_ff exists.
--
-- Locked down like staff_advances: row level security ON, NO policies, and all
-- privileges revoked from anon and authenticated. Every read and write goes
-- through API routes using the service role (which bypasses RLS); staff routes
-- only ever touch the signed-in person's own rows.
--
-- What the owner sees once applied: nothing changes until the new Payroll and
-- "My pool" screens ship.
--
-- Additive only: an older build ignores the new tables and columns and keeps
-- working. Apply on Hioc India before deploying the code that reads them.
-- Safe to run twice.
-- ===========================================================================

create table if not exists staff_pool_settings (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete restrict,
  monthly_inr     integer not null check (monthly_inr between 0 and 10000),
  effective_from  date not null
    constraint staff_pool_settings_first_of_month check (extract(day from effective_from) = 1),
  created_by      uuid references auth.users(id) on delete set null,
  created_at      timestamptz not null default now(),
  constraint staff_pool_settings_user_month_key unique (user_id, effective_from)
);

create table if not exists staff_pool_entries (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete restrict,
  amount_inr  integer not null check (amount_inr between 1 and 100000),
  given_on    date not null,
  note        text not null check (char_length(trim(note)) between 1 and 200),
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  removed_at  timestamptz,
  removed_by  uuid references auth.users(id) on delete set null,
  constraint staff_pool_entries_removed_by_needs_removed_at
    check (removed_by is null or removed_at is not null)
);

create index if not exists idx_staff_pool_entries_user_live
  on staff_pool_entries (user_id) where removed_at is null;

create table if not exists staff_pool_requests (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete restrict,
  amount_inr      integer not null check (amount_inr between 1 and 100000),
  emergency_type  text not null check (emergency_type in ('medical', 'family', 'accident', 'other')),
  explanation     text not null check (char_length(trim(explanation)) between 10 and 300),
  status          text not null default 'requested'
    check (status in ('requested', 'approved', 'declined', 'withdrawn')),
  requested_at    timestamptz not null default now(),
  decided_by      uuid references auth.users(id) on delete set null,
  decided_at      timestamptz,
  decision_note   text not null default '' check (char_length(decision_note) <= 200),
  paid_run_id     uuid references payroll_runs(id) on delete set null,
  constraint staff_pool_requests_decided_at_needed
    check (status not in ('approved', 'declined') or decided_at is not null),
  constraint staff_pool_requests_paid_only_if_approved
    check (paid_run_id is null or status = 'approved')
);

create unique index if not exists uq_staff_pool_requests_one_open
  on staff_pool_requests (user_id) where status = 'requested';

create index if not exists idx_staff_pool_requests_user_status
  on staff_pool_requests (user_id, status);

-- Frozen with the month, next to the rest of that person's payroll line.
alter table payroll_run_lines
  add column if not exists pool_added_inr integer not null default 0 check (pool_added_inr >= 0);
alter table payroll_run_lines
  add column if not exists pool_paid_inr integer not null default 0 check (pool_paid_inr >= 0);
alter table payroll_run_lines
  add column if not exists pool_ff boolean not null default false;

-- ── Lock down ───────────────────────────────────────────────────────────────
alter table staff_pool_settings enable row level security;
alter table staff_pool_entries  enable row level security;
alter table staff_pool_requests enable row level security;
revoke all on staff_pool_settings from anon, authenticated;
revoke all on staff_pool_entries  from anon, authenticated;
revoke all on staff_pool_requests from anon, authenticated;

-- ── Verify: (read-only; run after applying, in Hioc India) ──────────────────
-- 1. Columns; expect 6 rows for settings (id, user_id, monthly_inr,
--    effective_from, created_by, created_at), 9 for entries, 12 for requests.
--      select table_name, count(*) from information_schema.columns
--      where table_schema = 'public'
--        and table_name in ('staff_pool_settings', 'staff_pool_entries', 'staff_pool_requests')
--      group by table_name order by table_name;
-- 2. RLS is on; expect 3 rows, all relrowsecurity = true.
--      select relname, relrowsecurity from pg_class
--      where oid in ('public.staff_pool_settings'::regclass,
--                    'public.staff_pool_entries'::regclass,
--                    'public.staff_pool_requests'::regclass);
-- 3. No policies; expect 0 rows.
--      select * from pg_policies
--      where tablename in ('staff_pool_settings', 'staff_pool_entries', 'staff_pool_requests');
-- 4. No grants to anon/authenticated; expect 0 rows.
--      select table_name, grantee, privilege_type from information_schema.role_table_grants
--      where table_name in ('staff_pool_settings', 'staff_pool_entries', 'staff_pool_requests')
--        and grantee in ('anon', 'authenticated');
-- 5. Constraints; expect the checks named staff_pool_settings_first_of_month,
--    staff_pool_settings_user_month_key (unique), staff_pool_entries_removed_by_needs_removed_at,
--    staff_pool_requests_decided_at_needed, staff_pool_requests_paid_only_if_approved,
--    plus the amount/note/type/status checks and the foreign keys.
--      select conrelid::regclass, conname, pg_get_constraintdef(oid) from pg_constraint
--      where conrelid in ('public.staff_pool_settings'::regclass,
--                         'public.staff_pool_entries'::regclass,
--                         'public.staff_pool_requests'::regclass)
--      order by 1, 2;
-- 6. Indexes; expect idx_staff_pool_entries_user_live with "where (removed_at is null)",
--    uq_staff_pool_requests_one_open (unique, "where (status = 'requested'...)"),
--    and idx_staff_pool_requests_user_status.
--      select indexname, indexdef from pg_indexes
--      where indexname in ('idx_staff_pool_entries_user_live',
--                          'uq_staff_pool_requests_one_open',
--                          'idx_staff_pool_requests_user_status');
-- 7. Payroll columns; expect 3 rows: pool_added_inr integer NO 0,
--    pool_ff boolean NO false, pool_paid_inr integer NO 0.
--      select column_name, data_type, is_nullable, column_default
--      from information_schema.columns
--      where table_name = 'payroll_run_lines'
--        and column_name in ('pool_added_inr', 'pool_paid_inr', 'pool_ff')
--      order by column_name;
-- 8. Tables are empty at first; expect 0, 0, 0.
--      select (select count(*) from staff_pool_settings),
--             (select count(*) from staff_pool_entries),
--             (select count(*) from staff_pool_requests);
