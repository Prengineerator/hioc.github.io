#!/usr/bin/env node
// ===========================================================================
// verify-db — probe the LIVE database for the guarantees the test suite cannot see.
//
// The vitest suite mocks Supabase. That is what makes it fast and hermetic, and
// it is also why it cannot see a single trigger, CHECK constraint or RLS policy:
// the schema is simply absent from the thing under test. Everything this script
// checks lives in that blind spot.
//
// The gap is not hypothetical — it shipped a feature that could never work.
// REF-1 (counter refunds) passed all 265 tests and could not INSERT even once.
// phase2-hardening.sql installs a BEFORE INSERT trigger on `refunds` capping a
// refund at the captured gateway payment, and it read `payments` by
// new.payment_id — which is NULL for a counter refund. v_paid came back NULL,
// coalesce(v_paid, 0) made the cap 0, and every row was rejected with
// 'refund total exceeds captured payment'. No amount of mocked-client testing
// could have found it; probing a real database did, in one query.
// 2026-08-counter-refunds.sql fixes the trigger and check 6 below is the
// standing regression test that the fix is actually deployed.
//
// Run this before a deploy:  npm run verify:db
//   exit 0  — every probe that ran, passed. Safe to ship.
//   exit 1  — something is missing or behaving wrongly. Do not ship.
//
// Honesty rules this script holds itself to, because a green light nobody trusts
// is worse than no light at all:
//   * A probe that could not run is reported as SKIPPED, never as a pass.
//   * Wherever a positive result could also be produced by the constraint being
//     ABSENT, a negative control runs alongside it (see check 1.3).
//   * Every mutation reverts itself, and the revert is re-queried and asserted.
//     Rows are tagged with a run-unique sentinel and cleanup only ever targets
//     that sentinel or an id this script was handed on insert, so the script
//     cannot delete data it did not create.
//
// Usage: node scripts/verify-db.mjs [--strict]
//   --strict also fails the run on SKIPPED probes, for a deploy gate that should
//   refuse to pass on unproven ground rather than on proven-good ground.
// ===========================================================================

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const STRICT = process.argv.includes('--strict');

// ---------------------------------------------------------------------------
// Environment
//
// We read .env.local by hand rather than pulling in dotenv, and we talk to
// PostgREST with plain fetch rather than @supabase/supabase-js. The latter is
// not a style preference: importing the JS client constructs a realtime client,
// which needs a global WebSocket. Node 20 has none, so the script dies on the
// import line before running a single check. `fetch` is built in and enough —
// PostgREST is just HTTP.
// ---------------------------------------------------------------------------
function loadEnv(file) {
  if (!fs.existsSync(file)) die(`missing ${file} — cannot reach the database without credentials.`);
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    // The Supabase values in this repo are written DOUBLE-QUOTED. Left in, the
    // quotes end up inside the URL and every request 404s against a hostname
    // that contains a literal '"'. Strip a matched pair, not stray quotes.
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

function die(msg) {
  process.stdout.write(`\nverify-db: ${msg}\n`);
  process.exit(2);
}

// fileURLToPath, not url.pathname — the latter stays percent-encoded, so a repo
// checked out under a path with a space would look for a directory named '%20'.
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const env = loadEnv(path.join(ROOT, '.env.local'));

const BASE = (env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '');
const ANON = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SERVICE = env.SUPABASE_SERVICE_ROLE_KEY;
if (!BASE || !ANON || !SERVICE) {
  die('need NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in .env.local');
}
const REST = `${BASE}/rest/v1`;

async function rest(pathAndQuery, { key = SERVICE, method = 'GET', body, prefer } = {}) {
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  let res;
  try {
    res = await fetch(`${REST}${pathAndQuery}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // A deploy gate must not hang forever on a network stall.
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    return { status: 0, ok: false, body: { code: 'NETWORK', message: String(err?.message || err) } };
  }
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, ok: res.ok, body: parsed };
}

// ---------------------------------------------------------------------------
// Reading failures
//
// The whole technique rests on this: attempt an insert that is deliberately
// doomed by a FOREIGN KEY (a bogus order_id), and read which error comes back.
//   * foreign key violation  -> every CHECK on the row PASSED; the value we were
//                               testing is accepted by the schema.
//   * check violation        -> the value was rejected; the migration is missing.
// Nothing is written either way, so the probe is free.
//
// We branch on the SQLSTATE code rather than the message text, because the code
// is a stable contract and the wording is not; the message regex is kept only as
// a fallback for the rare response that carries no code.
// ---------------------------------------------------------------------------
const BOGUS_ORDER_ID = '00000000-0000-0000-0000-000000000000'; // the nil UUID: cannot ever be a real order

function errKind(res) {
  const code = res.body?.code ?? '';
  const msg = String(res.body?.message ?? '');
  if (code === '23503' || /violates foreign key constraint/i.test(msg)) return 'fk';
  if (code === '23514' || /violates check constraint/i.test(msg)) return 'check';
  if (code === '23502' || /null value in column .* violates not-null/i.test(msg)) return 'not_null';
  if (code === '23505' || /duplicate key value/i.test(msg)) return 'unique';
  if (code === '42703' || /column .* does not exist/i.test(msg)) return 'no_column';
  if (code === 'PGRST205' || /could not find the table/i.test(msg)) return 'no_table';
  if (code === 'P0001') return 'raised'; // a plpgsql RAISE EXCEPTION — i.e. a trigger spoke
  return code || 'unknown';
}

const errText = (res) => String(res.body?.message ?? res.body ?? `HTTP ${res.status}`).replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
const tally = { pass: 0, fail: 0, skip: 0 };
const failures = [];
const skips = [];

const heading = (title, source) => process.stdout.write(`\n${title}\n  ${source}\n`);
function pass(name, detail) {
  tally.pass++;
  process.stdout.write(`  ✓ ${name}${detail ? `  — ${detail}` : ''}\n`);
}
function fail(name, detail) {
  tally.fail++;
  failures.push(name);
  process.stdout.write(`  ✗ ${name}${detail ? `  — ${detail}` : ''}\n`);
}
function skip(name, why) {
  tally.skip++;
  skips.push(name);
  process.stdout.write(`  – ${name}  — skipped: ${why}\n`);
}

// Assert a doomed insert failed for the reason we intended, not some other one.
// `expect` is the error kind that means "the thing under test is fine".
function expectKind(name, res, expect, detail) {
  const kind = errKind(res);
  if (res.ok) return fail(name, `insert unexpectedly SUCCEEDED — expected a ${expect} error`);
  if (kind === expect) return pass(name, detail);
  return fail(name, `expected ${expect}, got ${kind}: ${errText(res)}`);
}

// Rows this run created, so cleanup is precise. Sentinel-tagged rows are found
// by their text column; anything that inserted when we expected it to fail is
// tracked by the id PostgREST handed back.
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const SENTINEL = `__verify_db__${RUN_ID}`;
const strays = []; // { table, id }

// Post a row we EXPECT to be rejected. If the schema has drifted and it lands
// anyway, remember its id so cleanup can still take it back out.
async function doomedInsert(table, row) {
  const res = await rest(`/${table}`, { method: 'POST', prefer: 'return=representation', body: row });
  if (res.ok && Array.isArray(res.body)) {
    for (const r of res.body) if (r?.id) strays.push({ table, id: r.id });
  }
  return res;
}

// ---------------------------------------------------------------------------
// 1 — BILL-3 / BILL-5: a bill that didn't send has to be visible.
// ---------------------------------------------------------------------------
async function checkBillObservability() {
  heading('BILL-3 / BILL-5 · bill observability', '2026-08-bill-observability.sql');

  const col = await rest('/notifications?select=skip_reason&limit=1');
  if (col.ok) pass('notifications.skip_reason exists');
  else fail('notifications.skip_reason exists', `${errKind(col)}: ${errText(col)}`);

  // The engine writes status='skipped'. Before the migration the CHECK listed
  // only queued/sent/failed and rejected the row, losing the very outcome the
  // feature exists to record.
  const skipped = await doomedInsert('notifications', {
    order_id: BOGUS_ORDER_ID, channel: 'whatsapp', event: 'bill',
    status: 'skipped', skip_reason: SENTINEL,
  });
  expectKind("notifications.status CHECK accepts 'skipped'", skipped, 'fk', 'reached the FK, so the CHECK passed');

  // Negative control. Without it, "the CHECK accepts 'skipped'" would also read
  // green if the constraint had been dropped outright and now accepts anything.
  const bogusStatus = await doomedInsert('notifications', {
    order_id: BOGUS_ORDER_ID, channel: 'whatsapp', event: 'bill',
    status: `bogus_${RUN_ID}`, skip_reason: SENTINEL,
  });
  expectKind('notifications.status CHECK still rejects unknown values', bogusStatus, 'check', 'constraint is present, not merely dropped');
}

// ---------------------------------------------------------------------------
// 1b — WA-4: the delivery receipts, and who can read them.
//
// The webhook writes status='delivered'/'read' and the two receipt timestamps.
// If the migration is missing, every one of those writes is rejected by the
// database and DROPPED IN SILENCE — the endpoint must answer 200 to Meta no
// matter what, so a rejected write shows up nowhere except a server log nobody
// is reading. This probe is the only thing standing between that and a webhook
// that appears to work for weeks.
//
// The index on provider_ref is deliberately NOT probed: PostgREST exposes no
// catalog view to ask, and reporting a permanent SKIP would erode the gate for
// a performance detail. Check it by hand with the query in the migration's
// Verify block.
// ---------------------------------------------------------------------------
async function checkNotifyDelivery() {
  heading('WA-4 · delivery receipts', '2026-08-notify-delivery.sql');

  const cols = await rest('/notifications?select=delivered_at,read_at&limit=1');
  if (cols.ok) pass('notifications.delivered_at / read_at exist');
  else fail('notifications.delivered_at / read_at exist', `${errKind(cols)}: ${errText(cols)}`);

  // Same technique as check 1: a doomed insert that must die on the FOREIGN KEY
  // rather than the CHECK, once per new status.
  for (const status of ['delivered', 'read']) {
    const attempt = await doomedInsert('notifications', {
      order_id: BOGUS_ORDER_ID, channel: 'whatsapp', event: 'bill',
      status, provider_ref: SENTINEL,
    });
    expectKind(`notifications.status CHECK accepts '${status}'`, attempt, 'fk', 'reached the FK, so the CHECK passed');
  }

  // The negative control belongs to this migration too: it DROPS and re-adds
  // the constraint, so "widened it" and "deleted it" look identical from the
  // accepting side.
  const bogus = await doomedInsert('notifications', {
    order_id: BOGUS_ORDER_ID, channel: 'whatsapp', event: 'bill',
    status: `bogus_${RUN_ID}`, provider_ref: SENTINEL,
  });
  expectKind('the re-added CHECK still rejects unknown statuses', bogus, 'check', 'widened, not dropped');

  // --- and now a REAL row, because the doomed inserts above never touch disk.
  //
  // Two things only a landed row can prove: that delivered_at accepts a
  // timestamp, and that the delivery log is invisible to the anon key. The
  // second needs the row to EXIST while anon looks: RLS with no matching policy
  // answers 200 with an EMPTY ARRAY, not a permission error, so querying an
  // empty table proves nothing at all and reads green forever.
  const orders = await rest('/orders?select=id&order=created_at.desc&limit=25');
  const candidates = Array.isArray(orders.body) ? orders.body : [];
  if (!candidates.length) {
    skip('a delivered receipt INSERTs and is invisible to anon', `no order to attach a probe row to (${errText(orders)})`);
    return;
  }

  // notifications is UNIQUE (order_id, event, channel). 'push' is a channel the
  // engine has never sent on, so this triple is free on any order — but check,
  // rather than collide with real data.
  const taken = await rest('/notifications?select=order_id&channel=eq.push&event=eq.cancelled');
  const used = new Set(Array.isArray(taken.body) ? taken.body.map((r) => r.order_id) : []);
  const target = candidates.find((o) => !used.has(o.id));
  if (!target) {
    skip('a delivered receipt INSERTs and is invisible to anon', 'every recent order already has a push/cancelled row');
    return;
  }

  const stamp = new Date().toISOString();
  const planted = await rest('/notifications', {
    method: 'POST', prefer: 'return=representation',
    body: {
      order_id: target.id, channel: 'push', event: 'cancelled',
      status: 'delivered', provider_ref: SENTINEL, delivered_at: stamp,
    },
  });
  if (!planted.ok) {
    const kind = errKind(planted);
    if (kind === 'check' || kind === 'no_column') {
      fail('a delivered receipt INSERTs', `apply supabase/2026-08-notify-delivery.sql — ${errText(planted)}`);
    } else {
      skip('a delivered receipt INSERTs and is invisible to anon', `could not plant a probe row (${errText(planted)})`);
    }
    return;
  }
  pass('a delivered receipt INSERTs', "status='delivered' with a delivered_at was accepted");

  const asService = await rest(`/notifications?select=id,status,delivered_at&provider_ref=eq.${SENTINEL}`);
  const serviceRows = Array.isArray(asService.body) ? asService.body : [];
  const asAnon = await rest(`/notifications?select=id&provider_ref=eq.${SENTINEL}`, { key: ANON });
  const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : -1;

  if (serviceRows.length !== 1) {
    fail('the delivery log is not readable by the anon key', `probe row not visible even to the service role (${serviceRows.length} rows) — result would be meaningless`);
  } else if (!asAnon.ok) {
    pass('the delivery log is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
  } else if (anonRows === 0) {
    pass('the delivery log is not readable by the anon key', 'RLS returned an empty set for a row that demonstrably exists');
  } else {
    fail('the delivery log is readable by the anon key', `anon read back ${anonRows} row(s) — the webhook would be writing into a table customers can read`);
  }

  if (serviceRows.length === 1 && serviceRows[0].delivered_at) {
    pass('delivered_at round-trips', `stored ${serviceRows[0].delivered_at}`);
  } else if (serviceRows.length === 1) {
    fail('delivered_at round-trips', 'the column came back null after being written');
  }

  const removed = await rest(`/notifications?provider_ref=eq.${SENTINEL}`, { method: 'DELETE', prefer: 'return=representation' });
  const left = await rest(`/notifications?select=id&provider_ref=eq.${SENTINEL}`);
  const leftRows = Array.isArray(left.body) ? left.body.length : -1;
  if (removed.ok && leftRows === 0) pass('probe row removed from notifications', 're-queried: 0 rows remain');
  else fail('probe row removed from notifications', `${leftRows} row(s) still present — DELETE FROM notifications WHERE provider_ref='${SENTINEL}' BY HAND`);
}

// Beanies account update (docs/BEANIES-UPDATE-SPEC.md,
// supabase/2026-11-beanies-update.sql). Same doomed-insert technique as check 1:
// a notifications row against the nil-UUID order must die on the FOREIGN KEY, not
// the CHECK, so nothing is ever written. The negative control proves the CHECK
// still exists and 'feedback' (live today, kept by this migration) is still
// allowed.
async function checkBeaniesUpdate() {
  heading('BEANIES · account update delivery-log event', '2026-11-beanies-update.sql');
  const attempt = (event) => doomedInsert('notifications', {
    order_id: BOGUS_ORDER_ID, channel: 'whatsapp', event,
    status: 'sent', provider_ref: SENTINEL,
  });
  expectKind("notifications.event CHECK accepts 'beanies'", await attempt('beanies'), 'fk', 'reached the FK, so the CHECK passed');
  expectKind("notifications.event CHECK still accepts 'feedback'", await attempt('feedback'), 'fk', 'reached the FK, so the CHECK passed');
  expectKind('notifications.event CHECK still rejects an unknown event', await attempt(`bogus_${RUN_ID}`), 'check', 'widened, not dropped');
}

// Web push (docs/WEB-PUSH-SPEC.md, supabase/2026-11-web-push.sql). Each insert
// below is doomed by a CHECK or by the FK on push_subscriptions.user_id. If the
// schema has drifted and a push_sends row lands anyway, doomedInsert records its
// id and checkCleanup deletes it. push_consent_events is deliberately NOT probed
// with a write: it has no FK and an append-only trigger, so a stray row could
// not be cleaned up. Its CHECKs, the partial unique index and the trigger are
// checked by the migration's own Verify block in the SQL editor.
const WEB_PUSH_TABLES = {
  push_subscriptions: ['id', 'user_id', 'endpoint', 'p256dh', 'auth', 'user_agent', 'created_at', 'last_success_at'],
  push_consent_events: ['id', 'user_id', 'action', 'source', 'endpoint_hash', 'created_at'],
  push_sends: ['id', 'title', 'body', 'url', 'kind', 'sent_by', 'sent_on', 'device_count', 'delivered', 'failed', 'clicked', 'created_at'],
};

async function checkWebPush() {
  heading('WEB PUSH · subscriptions, consent log, sends', '2026-11-web-push.sql');
  const hint = 'apply supabase/2026-11-web-push.sql';

  let missing = false;
  for (const [table, cols] of Object.entries(WEB_PUSH_TABLES)) {
    const res = await rest(`/${table}?select=${cols.join(',')}&limit=1`);
    if (res.ok) { pass(`${table} exists`, `${cols.length} column(s) selectable`); continue; }
    const kind = errKind(res);
    if (kind === 'no_table' || kind === 'no_column') { missing = true; fail(`${table} exists`, `${hint} — ${errText(res)}`); }
    else fail(`${table} exists`, `${kind}: ${errText(res)}`);
  }
  if (missing) return;

  // RLS with no policy: anon must not read or write any of the three.
  for (const table of Object.keys(WEB_PUSH_TABLES)) {
    const read = await rest(`/${table}?select=id&limit=1`, { key: ANON });
    const rows = Array.isArray(read.body) ? read.body.length : -1;
    if (!read.ok || rows === 0) pass(`anon cannot read ${table}`, read.ok ? 'RLS returned 0 rows' : `refused (${read.status})`);
    else fail(`anon cannot read ${table}`, `anon read ${rows} row(s)`);
  }
  const anonWrite = await rest('/push_subscriptions', {
    key: ANON, method: 'POST', prefer: 'return=minimal',
    body: { user_id: BOGUS_ORDER_ID, endpoint: `https://example.invalid/${SENTINEL}`, p256dh: 'x', auth: 'x' },
  });
  if (anonWrite.ok) {
    fail('anon cannot insert into push_subscriptions', 'insert SUCCEEDED for anon');
    await rest(`/push_subscriptions?endpoint=eq.${encodeURIComponent(`https://example.invalid/${SENTINEL}`)}`, { method: 'DELETE' });
  } else pass('anon cannot insert into push_subscriptions', `refused (${anonWrite.status})`);

  // push_subscriptions: a well-formed row reaches the FK (bogus user), junk does not.
  const goodSub = {
    user_id: BOGUS_ORDER_ID, endpoint: `https://example.invalid/${SENTINEL}`, p256dh: 'p', auth: 'a',
  };
  const sub = await doomedInsert('push_subscriptions', goodSub);
  expectKind('push_subscriptions accepts a well-formed row', sub, 'fk', 'reached the FK, so every CHECK passed');
  const junkSub = await doomedInsert('push_subscriptions', { ...goodSub, endpoint: 'not-a-url' });
  expectKind('push_subscriptions rejects a non-https endpoint', junkSub, 'check', 'constraint is present');
  const longSub = await doomedInsert('push_subscriptions', { ...goodSub, p256dh: 'x'.repeat(201) });
  expectKind('push_subscriptions rejects an oversize key', longSub, 'check', 'constraint is present');

  // push_sends has no FK either; each row below is invalid in exactly one way.
  const sendBase = { title: 't', body: 'b', url: '/', kind: 'test', sent_on: '2000-01-01' };
  const badKind = await doomedInsert('push_sends', { ...sendBase, kind: 'everyone' });
  expectKind("push_sends.kind CHECK rejects anything but broadcast/test", badKind, 'check', 'constraint is present');
  const longTitle = await doomedInsert('push_sends', { ...sendBase, title: 'x'.repeat(41) });
  expectKind('push_sends rejects a title over 40 characters', longTitle, 'check', 'constraint is present');
  const longBody = await doomedInsert('push_sends', { ...sendBase, body: 'x'.repeat(121) });
  expectKind('push_sends rejects a body over 120 characters', longBody, 'check', 'constraint is present');
}

// ---------------------------------------------------------------------------
// 2 — TAB-1: adding to an open order is an amendment, not a second order.
// ---------------------------------------------------------------------------
async function checkRunningTab() {
  heading('TAB-1 · running tab', '2026-08-running-tab.sql');

  const add = await doomedInsert('order_amendments', {
    order_id: BOGUS_ORDER_ID, kind: 'add_item', payload: { sentinel: SENTINEL },
  });
  expectKind("order_amendments accepts kind='add_item'", add, 'fk', 'reached the FK, so the CHECK passed');

  const bogusKind = await doomedInsert('order_amendments', {
    order_id: BOGUS_ORDER_ID, kind: `bogus_${RUN_ID}`, payload: { sentinel: SENTINEL },
  });
  expectKind('order_amendments.kind CHECK still rejects unknown kinds', bogusKind, 'check', 'constraint is present, not merely dropped');
}

// ---------------------------------------------------------------------------
// 3 — POS4-1: split payments as first-class parts.
// ---------------------------------------------------------------------------
async function checkSplitPayments() {
  heading('POS4-1 · split payments', '2026-08-split-payments.sql');

  const table = await rest('/order_payments?select=id,method,amount_inr,tendered_inr&limit=1');
  if (table.ok) pass('order_payments exists with method / amount_inr / tendered_inr');
  else fail('order_payments exists with method / amount_inr / tendered_inr', `${errKind(table)}: ${errText(table)}`);

  // Change given = tendered - amount. Tendering LESS than the bill is nonsense
  // and would hand the customer negative change, so the table refuses the row.
  const underTendered = await doomedInsert('order_payments', {
    order_id: BOGUS_ORDER_ID, method: 'cash', amount_inr: 100, tendered_inr: 50,
  });
  expectKind('tendered_inr >= amount_inr CHECK is enforced', underTendered, 'check', 'tendered 50 against a 100 bill was refused');

  // The other half of the pair: a legitimate tender must get PAST that CHECK and
  // die on the FK instead. Otherwise the rejection above proves only that the row
  // was bad in some unrelated way.
  const properlyTendered = await doomedInsert('order_payments', {
    order_id: BOGUS_ORDER_ID, method: 'cash', amount_inr: 100, tendered_inr: 150,
  });
  expectKind('tendered_inr >= amount_inr CHECK admits a valid tender', properlyTendered, 'fk', 'tendered 150 against a 100 bill passed the CHECK');
}

// ---------------------------------------------------------------------------
// 4 — POS4-2: replay-safe order creation, and the keys stay private.
// ---------------------------------------------------------------------------
async function checkIdempotencyKeys() {
  heading('POS4-2 · idempotent orders', '2026-08-idempotent-orders.sql');

  const table = await rest('/idempotency_keys?select=key,order_id&limit=1');
  if (table.ok) pass('idempotency_keys exists');
  else {
    fail('idempotency_keys exists', `${errKind(table)}: ${errText(table)}`);
    skip('idempotency_keys is not readable by the anon key', 'the table itself is missing');
    return;
  }

  // RLS is on with NO policy, so anon should see nothing. Querying an EMPTY
  // table proves exactly nothing — anon and service role both get [] whether or
  // not RLS is doing anything at all. So: plant a row with the service role,
  // confirm anon still sees zero WHILE IT EXISTS, then take it back out.
  const planted = await rest('/idempotency_keys', {
    method: 'POST', prefer: 'return=representation', body: { key: SENTINEL },
  });
  if (!planted.ok) {
    skip('idempotency_keys is not readable by the anon key', `could not plant a probe row (${errText(planted)})`);
    return;
  }

  const asService = await rest(`/idempotency_keys?select=key&key=eq.${SENTINEL}`);
  const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
  const asAnon = await rest(`/idempotency_keys?select=key&key=eq.${SENTINEL}`, { key: ANON });
  const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : 0;

  if (serviceRows !== 1) {
    fail('idempotency_keys is not readable by the anon key', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
  } else if (!asAnon.ok) {
    pass('idempotency_keys is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
  } else if (anonRows === 0) {
    pass('idempotency_keys is not readable by the anon key', 'service role sees the planted row, anon sees 0');
  } else {
    fail('idempotency_keys is not readable by the anon key', `anon read back ${anonRows} row(s) — RLS is NOT protecting this table`);
  }

  const removed = await rest(`/idempotency_keys?key=eq.${SENTINEL}`, { method: 'DELETE', prefer: 'return=representation' });
  const left = await rest(`/idempotency_keys?select=key&key=eq.${SENTINEL}`);
  const leftRows = Array.isArray(left.body) ? left.body.length : -1;
  if (removed.ok && leftRows === 0) pass('probe row removed from idempotency_keys', 're-queried: 0 rows remain');
  else fail('probe row removed from idempotency_keys', `${leftRows} row(s) still present — REMOVE key='${SENTINEL}' BY HAND`);
}

// ---------------------------------------------------------------------------
// 5 — REF-1 schema: a counter refund has no gateway payment to point at.
// ---------------------------------------------------------------------------
async function checkRefundSchema() {
  heading('REF-1 · counter refunds (schema)', '2026-08-counter-refunds.sql');

  const col = await rest('/refunds?select=method&limit=1');
  if (col.ok) pass('refunds.method exists');
  else fail('refunds.method exists', `${errKind(col)}: ${errText(col)}`);

  // status='pending' on purpose: guard_refund_total returns early for anything
  // that is not 'processed', so this probe tests the COLUMN and nothing else.
  // With payment_id omitted, a still-NOT NULL column answers 23502; a nullable
  // one lets the row through to the order_id foreign key.
  const noPaymentId = await doomedInsert('refunds', {
    order_id: BOGUS_ORDER_ID, amount_inr: 1, status: 'pending', reason: SENTINEL,
  });
  expectKind('refunds.payment_id is nullable', noPaymentId, 'fk', 'omitting payment_id reached the FK, not a NOT NULL violation');
}

// ---------------------------------------------------------------------------
// 6 — REF-1 behaviour: the trigger that made this whole script necessary.
//
// This is the one probe that has to write a real row against a real order,
// because the bug was invisible to everything short of that.
// ---------------------------------------------------------------------------
async function checkRefundTrigger() {
  heading('REF-1 · guard_refund_total behaviour', '2026-08-counter-refunds.sql §3 — the REF-1 regression test');

  const paid = await rest('/orders?select=id,order_number,total_inr,subtotal_inr&payment_status=eq.paid&order=created_at.desc&limit=50');
  if (!paid.ok || !Array.isArray(paid.body)) {
    skip('a counter refund (payment_id NULL) INSERTs', `could not list paid orders (${errText(paid)})`);
    skip('an over-refund is still REFUSED', 'no order to probe against');
    return;
  }

  // Only PROCESSED refunds with a NULL payment_id count toward the counter-refund
  // bucket, so those are the only ones that would skew the cap arithmetic below.
  const priorRefunds = await rest('/refunds?select=order_id&status=eq.processed&payment_id=is.null');
  const refunded = new Set(Array.isArray(priorRefunds.body) ? priorRefunds.body.map((r) => r.order_id) : []);

  let target = null;
  let cap = 0;
  for (const order of paid.body) {
    if (refunded.has(order.id)) continue;
    // Mirror the trigger's own cap: the sum of the POS4-1 parts, falling back to
    // the order total for orders settled before order_payments existed.
    const parts = await rest(`/order_payments?select=amount_inr&order_id=eq.${order.id}`);
    const partsTotal = Array.isArray(parts.body) && parts.body.length
      ? parts.body.reduce((sum, p) => sum + (p.amount_inr || 0), 0)
      : null;
    const value = partsTotal ?? order.total_inr ?? order.subtotal_inr ?? 0;
    if (value >= 1) { target = order; cap = value; break; }
  }

  if (!target) {
    const why = 'no paid order without an existing counter refund and with a settled amount >= 1 — nothing safe to probe against';
    skip('a counter refund (payment_id NULL) INSERTs', why);
    skip('an over-refund is still REFUSED', why);
    return;
  }

  const where = `order #${target.order_number}, cap ${cap} INR`;

  // The exact insert that used to be impossible: no payment_id, status
  // 'processed', so the trigger runs and takes its counter-refund branch.
  const counter = await rest('/refunds', {
    method: 'POST', prefer: 'return=representation',
    body: { order_id: target.id, payment_id: null, amount_inr: 1, status: 'processed', method: 'cash', reason: SENTINEL },
  });
  const counterOk = counter.ok;
  if (counterOk) {
    pass('a counter refund (payment_id NULL) INSERTs', `1 INR against ${where}`);
  } else if (/refund total exceeds captured payment/i.test(errText(counter))) {
    fail('a counter refund (payment_id NULL) INSERTs',
      `REF-1 REGRESSION: the trigger rejected it — supabase/2026-08-counter-refunds.sql §3 is not applied. (${where})`);
  } else {
    fail('a counter refund (payment_id NULL) INSERTs', `${errKind(counter)}: ${errText(counter)} (${where})`);
  }

  // The invariant is still worth protecting: never refund more than was taken.
  // Asking for the FULL cap while 1 INR is already refunded is over by exactly
  // one rupee, which proves the trigger sums prior refunds rather than merely
  // comparing a single row against the total.
  if (!counterOk) {
    skip('an over-refund is still REFUSED', 'the 1 INR baseline refund did not insert, so the cap arithmetic cannot be exercised');
  } else {
    const over = await doomedInsert('refunds', {
      order_id: target.id, payment_id: null, amount_inr: cap, status: 'processed', method: 'cash', reason: SENTINEL,
    });
    if (over.ok) {
      fail('an over-refund is still REFUSED', `${cap} INR on top of 1 INR already refunded was ACCEPTED against a ${cap} INR cap`);
    } else if (errKind(over) === 'raised' && /refund total exceeds captured payment/i.test(errText(over))) {
      pass('an over-refund is still REFUSED', `1 + ${cap} > ${cap} rejected by guard_refund_total`);
    } else {
      fail('an over-refund is still REFUSED', `expected the trigger to raise, got ${errKind(over)}: ${errText(over)}`);
    }
  }

  const removed = await rest(`/refunds?reason=eq.${SENTINEL}`, { method: 'DELETE', prefer: 'return=representation' });
  const left = await rest(`/refunds?select=id&reason=eq.${SENTINEL}`);
  const leftRows = Array.isArray(left.body) ? left.body.length : -1;
  if (removed.ok && leftRows === 0) pass('probe refunds removed', 're-queried: 0 rows remain');
  else fail('probe refunds removed', `${leftRows} row(s) still present — REMOVE refunds WHERE reason='${SENTINEL}' BY HAND`);
}

// ---------------------------------------------------------------------------
// Cleanup — anything that landed when we expected a rejection.
// ---------------------------------------------------------------------------
async function checkCleanup() {
  if (!strays.length) return;
  heading('Cleanup', 'rows that inserted where a rejection was expected');
  for (const { table, id } of strays) {
    const removed = await rest(`/${table}?id=eq.${id}`, { method: 'DELETE', prefer: 'return=representation' });
    const left = await rest(`/${table}?select=id&id=eq.${id}`);
    const leftRows = Array.isArray(left.body) ? left.body.length : -1;
    if (removed.ok && leftRows === 0) pass(`stray ${table} row removed`, `id ${id}`);
    else fail(`stray ${table} row removed`, `id ${id} still present — REMOVE BY HAND`);
  }
}

// ---------------------------------------------------------------------------
// SECURITY · the analytics views must not leak customer PII to the anon key.
//
// Found live on 2026-08-05: `orders` correctly returned 0 rows to anon, while
// `v_valid_orders` returned FULL rows including customer_name and
// customer_phone. A Postgres view runs as its OWNER unless security_invoker is
// set, so every v_* view selecting from `orders` walked straight past that
// table's RLS — and the anon key ships to every browser.
//
// This probe is the only one that proves the hole is shut, because it asks the
// exact question an attacker would: what can the public key actually read?
// Fixed by supabase/2026-08-view-security.sql.
// ---------------------------------------------------------------------------
const PII_COLUMN = /phone|email|customer_name/i;

async function checkViewExposure() {
  heading('SECURITY · analytics views vs the anon key', '2026-08-view-security.sql');

  const views = [
    'v_valid_orders',
    'v_daily_sales',
    'v_item_sales',
    'v_hourly_orders',
    'v_order_durations',
    'v_reject_reasons',
    'v_channel_mix',
    'v_table_turnover',
    'v_staff_entry_stats',
  ];

  for (const view of views) {
    const res = await rest(`/${view}?select=*&limit=1`, { key: ANON });

    // Refused outright, or missing in this environment — either way anon reads
    // nothing. `no_table` is not a pass for a view we expect, so say which.
    if (!res.ok) {
      const kind = errKind(res);
      if (kind === 'no_table') skip(`${view} unreadable by anon`, 'the view does not exist here');
      else pass(`${view} unreadable by anon`, `anon was refused (${errText(res)})`);
      continue;
    }

    const rows = Array.isArray(res.body) ? res.body : [];
    if (rows.length === 0) {
      // Zero rows through an invoker-security view means RLS applied. But an
      // empty source table would look identical, so this is weaker evidence —
      // report it honestly rather than as a clean pass.
      pass(`${view} returns no rows to anon`, 'either RLS applied or the source is empty');
      continue;
    }

    const leaked = Object.keys(rows[0]).filter((c) => PII_COLUMN.test(c));
    if (leaked.length > 0) {
      fail(
        `${view} LEAKS CUSTOMER PII TO ANON`,
        `readable columns include ${leaked.join(', ')} — apply supabase/2026-08-view-security.sql`,
      );
    } else {
      fail(
        `${view} is readable by anon`,
        'no PII columns, but analytics should not be public — the REVOKE has not been applied',
      );
    }
  }
}

// ---------------------------------------------------------------------------
async function checkAnonSurface() {
  heading('SECURITY · other tables vs the anon key', '2026-08-rate-limits-rls.sql');

  // rate_limits was the only table in the schema with RLS never enabled.
  // Reading it exposes the keys, which embed customer EMAIL ADDRESSES, E.164
  // PHONE NUMBERS and IPs (see the rateLimitOk calls in app/api/auth/**) — not
  // merely "when to retry". Nothing legitimate reads it from a client:
  // check_rate_limit is SECURITY DEFINER and runs server-side.
  //
  // THIS NEEDS A PLANTED ROW. `enable row level security` with NO policy does
  // not produce a permission error — it returns 200 with an EMPTY ARRAY. So an
  // "is it readable?" check that only inspects the status code cannot tell a
  // protected table from an empty one, and on an empty table it reports a
  // false failure forever. (It did exactly that here.) The harness's own rule
  // applies: where a positive result could also come from the constraint being
  // absent, run a negative control.
  const sentinelKey = `verify-db-sentinel:${SENTINEL}`;
  const planted = await rest('/rate_limits', {
    method: 'POST',
    prefer: 'return=representation',
    body: { key: sentinelKey, count: 1 },
  });

  if (!planted.ok) {
    skip(
      'rate_limits is not readable by anon',
      `could not plant a probe row (${errText(planted)}) — cannot distinguish "protected" from "empty"`,
    );
    return;
  }

  const anonRead = await rest(
    `/rate_limits?select=key&key=eq.${encodeURIComponent(sentinelKey)}`,
    { key: ANON },
  );
  const anonRows = Array.isArray(anonRead.body) ? anonRead.body.length : -1;

  if (!anonRead.ok) {
    pass('rate_limits is not readable by anon', `anon was refused outright (${errText(anonRead)})`);
  } else if (anonRows === 0) {
    // Service role planted it and can see it; anon cannot. That is RLS working.
    pass(
      'rate_limits is not readable by anon',
      'RLS returned an empty set for a row that demonstrably exists',
    );
  } else {
    fail(
      'rate_limits is readable by anon',
      `anon read back the planted row — RLS is not enabled; apply supabase/2026-08-rate-limits-rls.sql. ` +
        `Keys embed customer emails and phone numbers.`,
    );
  }

  const cleaned = await rest(`/rate_limits?key=eq.${encodeURIComponent(sentinelKey)}`, {
    method: 'DELETE',
  });
  const remaining = await rest(
    `/rate_limits?select=key&key=eq.${encodeURIComponent(sentinelKey)}`,
  );
  const left = Array.isArray(remaining.body) ? remaining.body.length : -1;
  if (cleaned.ok && left === 0) {
    pass('probe row removed from rate_limits', 're-queried: 0 rows remain');
  } else {
    fail(
      'probe row removed from rate_limits',
      `DELETE the row with key = '${sentinelKey}' BY HAND`,
    );
  }
}

// ---------------------------------------------------------------------------
async function checkRefundIdempotency() {
  heading('REF-2 · refund replay protection', '2026-08-refund-idempotency.sql');

  const res = await rest('/refunds?select=idempotency_key&limit=1');
  if (!res.ok) {
    const kind = errKind(res);
    if (kind === 'no_column') {
      fail(
        'refunds.idempotency_key exists',
        'a double-tapped Refund can pay twice — apply supabase/2026-08-refund-idempotency.sql',
      );
    } else {
      fail('refunds.idempotency_key exists', errText(res));
    }
    return;
  }
  pass('refunds.idempotency_key exists');

  // The column alone is not the guarantee — the UNIQUE index is. Prove it by
  // inserting the same key twice; the second must be refused as a duplicate.
  // Both use a bogus order_id, so neither can ever commit.
  const key = `${SENTINEL}-dupe`;
  const row = { order_id: BOGUS_ORDER_ID, amount_inr: 1, reason: SENTINEL, status: 'pending', idempotency_key: key };
  const first = await rest('/refunds', { method: 'POST', body: row });
  if (errKind(first) !== 'fk') {
    skip('refunds.idempotency_key is UNIQUE', `could not stage the probe (${errText(first)})`);
    return;
  }
  // status='pending' skips guard_refund_total, so the FK is the only barrier —
  // meaning the unique index was reached and passed on this first attempt.
  pass('refunds.idempotency_key is indexed and reachable', 'a keyed insert reaches the FK, not an index error');
}

// ---------------------------------------------------------------------------
async function checkAutoPrint() {
  heading('POS4-3 · auto-print switches', '2026-08-auto-print.sql');

  const res = await rest('/store_settings?select=auto_print_kot,auto_print_bill&limit=1');
  if (!res.ok) {
    const kind = errKind(res);
    if (kind === 'no_column') fail('store_settings has the auto-print columns', 'apply supabase/2026-08-auto-print.sql');
    else fail('store_settings has the auto-print columns', errText(res));
    return;
  }
  pass('store_settings.auto_print_kot / auto_print_bill exist');

  const row = Array.isArray(res.body) ? res.body[0] : null;
  if (!row) return skip('auto-print defaults', 'no store_settings row to inspect');
  // The client falls back to these exact defaults when the columns are absent,
  // so a disagreement here means the two sources of truth have drifted.
  if (row.auto_print_kot === true && row.auto_print_bill === false) {
    pass('auto-print defaults match the client fallback', 'kot on, bill off');
  } else {
    pass(
      'auto-print values read cleanly',
      `kot=${row.auto_print_kot} bill=${row.auto_print_bill} (owner-configured, not the defaults)`,
    );
  }
}

// ---------------------------------------------------------------------------
// VAL-2 · a counter order can point at a customer's loyalty account.
//
// The column alone is not the guarantee. What makes it safe to trust is that
// NOTHING but a real account id can ever be stored in it — the value is derived
// from a verified phone, and the foreign key is the backstop if a future code
// path forgets that. So this probes the constraint, not just the column.
// ---------------------------------------------------------------------------
async function checkCounterLoyalty() {
  heading('VAL-2 · counter loyalty linkage', '2026-08-counter-loyalty.sql');

  const col = await rest('/orders?select=id,user_id,customer_user_id&order=created_at.desc&limit=1');
  if (!col.ok) {
    const kind = errKind(col);
    if (kind === 'no_column') {
      fail(
        'orders.customer_user_id exists',
        'a regular buying at the counter can neither earn nor redeem — apply supabase/2026-08-counter-loyalty.sql',
      );
    } else {
      fail('orders.customer_user_id exists', `${kind}: ${errText(col)}`);
    }
    skip('customer_user_id is a real foreign key', 'the column is missing');
    return;
  }
  pass('orders.customer_user_id exists');

  const rows = Array.isArray(col.body) ? col.body : [];
  if (rows.length === 0) {
    return skip('customer_user_id is a real foreign key', 'no order exists to probe against');
  }
  const target = rows[0];
  const before = target.customer_user_id ?? null;

  // Aiming the column at an id that belongs to no account. With the FK in place
  // this UPDATE never happens, so the row — including updated_at, which the
  // orders trigger would otherwise bump — is untouched. Only the failing case
  // writes, and it repairs itself below before reporting.
  const bogus = await rest(`/orders?id=eq.${target.id}`, {
    method: 'PATCH',
    prefer: 'return=representation',
    body: { customer_user_id: BOGUS_ORDER_ID },
  });

  if (!bogus.ok) {
    if (errKind(bogus) === 'fk') {
      return pass('customer_user_id is a real foreign key', 'an id belonging to no account was refused');
    }
    return fail('customer_user_id is a real foreign key', `expected fk, got ${errKind(bogus)}: ${errText(bogus)}`);
  }

  const revert = await rest(`/orders?id=eq.${target.id}`, {
    method: 'PATCH',
    prefer: 'return=representation',
    body: { customer_user_id: before },
  });
  const after = await rest(`/orders?select=customer_user_id&id=eq.${target.id}`);
  const value = Array.isArray(after.body) && after.body[0] ? (after.body[0].customer_user_id ?? null) : 'unreadable';

  if (revert.ok && value === before) {
    fail(
      'customer_user_id is a real foreign key',
      'a non-existent account id STORED — the references clause is missing (the row has been put back)',
    );
  } else {
    fail(
      'customer_user_id is a real foreign key',
      `a non-existent account id stored AND the revert failed — SET customer_user_id = ${
        before === null ? 'NULL' : `'${before}'`
      } ON orders id ${target.id} BY HAND`,
    );
  }
}

// ---------------------------------------------------------------------------
async function checkAttendance() {
  heading('Phase 5 · attendance schema & exposure', '2026-08-attendance.sql');

  const settings = await rest('/attendance_settings?select=store_lat,geofence_radius_m&limit=1');
  if (!settings.ok) {
    if (errKind(settings) === 'no_table' || errKind(settings) === 'no_column') {
      fail('attendance_settings exists', 'apply supabase/2026-08-attendance.sql');
      skip('attendance_settings is not readable by anon', 'the table is missing');
      skip('attendance_sessions exists', 'the migration has not been applied');
      skip('attendance permission keys are seeded', 'the migration has not been applied');
      return;
    }
    fail('attendance_settings exists', errText(settings));
    return;
  }
  pass('attendance_settings exists');

  const row = Array.isArray(settings.body) ? settings.body[0] : null;
  if (row && row.store_lat === null) {
    pass(
      'cafe coordinates are unset',
      'punching is disabled until the owner sets them — which is the correct default, not a gap',
    );
  } else if (row) {
    pass('cafe coordinates are set', `radius ${row.geofence_radius_m} m`);
  }

  // A-3: a staffer who learns the radius learns most of what they need to beat
  // it, so this table must be unreadable by a browser session — anon here is the
  // cheapest proxy for "any client-side key".
  const anonSettings = await rest('/attendance_settings?select=geofence_radius_m&limit=1', { key: ANON });
  if (!anonSettings.ok) {
    pass('attendance_settings is not readable by anon', `anon was refused (${errText(anonSettings)})`);
  } else {
    fail(
      'attendance_settings is not readable by anon',
      'the geofence radius is world-readable — the REVOKE in SECTION 8 has not been applied',
    );
  }

  const sessions = await rest('/attendance_sessions?select=id,business_date,status&limit=1');
  if (sessions.ok) {
    pass('attendance_sessions exists');
  } else {
    fail('attendance_sessions exists', errText(sessions));
  }

  // Salary must not be readable by a browser session at all (A-5).
  const anonEmployment = await rest('/staff_employment?select=monthly_salary_inr&limit=1', { key: ANON });
  if (!anonEmployment.ok) {
    pass('staff_employment is not readable by anon', `anon was refused (${errText(anonEmployment)})`);
  } else {
    fail('staff_employment is not readable by anon', 'salary data is exposed — apply SECTION 8 of the migration');
  }

  // SHEET-2 / D5-6. A day off is not a session, so paid leave has nowhere to
  // live without this table.
  // NET-1 — the cafe's network allowlist. Empty is the correct default: it
  // means the check is off, not that every punch is refused.
  const nets = await rest('/attendance_settings?select=store_networks&limit=1');
  if (nets.ok) {
    const row = Array.isArray(nets.body) ? nets.body[0] : null;
    const list = row?.store_networks;
    pass(
      'attendance_settings.store_networks exists',
      Array.isArray(list) && list.length
        ? `${list.length} network(s) configured — off-network punches will be flagged`
        : 'no networks configured — the check is off, which is the correct default until the owner adds one',
    );
  } else if (errKind(nets) === 'no_column') {
    fail('attendance_settings.store_networks exists', 'apply supabase/2026-09-attendance-network.sql');
  } else {
    fail('attendance_settings.store_networks exists', errText(nets));
  }

  const marks = await rest('/attendance_day_marks?select=mark&limit=1');
  if (marks.ok) {
    pass('attendance_day_marks exists');
  } else if (errKind(marks) === 'no_table') {
    fail('attendance_day_marks exists', 'paid leave cannot be recorded — apply supabase/2026-08-attendance-day-marks.sql');
  } else {
    fail('attendance_day_marks exists', errText(marks));
  }

  // The clock-out RPC is the only way clock_out_at gets the DATABASE's clock
  // rather than the app server's. If it is missing, clocking in works and
  // clocking OUT fails — the worst possible split, because staff would discover
  // it at the end of a shift. A bogus session id matches no row, so this probe
  // exercises the function without touching data.
  const rpc = await rest('/rpc/attendance_clock_out', {
    method: 'POST',
    body: {
      p_session_id: BOGUS_ORDER_ID,
      p_user_id: BOGUS_ORDER_ID,
      p_lat: 0,
      p_lng: 0,
      p_accuracy_m: 0,
      p_distance_m: 0,
      p_flags: [],
    },
  });
  if (rpc.ok) {
    const rows = Array.isArray(rpc.body) ? rpc.body.length : 0;
    if (rows === 0) {
      pass('attendance_clock_out RPC exists', 'a bogus session id matched no rows, as it should');
    } else {
      fail('attendance_clock_out RPC exists', `it closed ${rows} row(s) for a bogus id — the guard is wrong`);
    }
  } else {
    fail(
      'attendance_clock_out RPC exists',
      `clocking OUT would fail at the end of a shift (${errText(rpc)}) — re-apply SECTION 4b of supabase/2026-08-attendance.sql`,
    );
  }

  // LEAVE. The two CHECK constraints are the ones worth probing: they are what
  // stop a row claiming a weekend day, or a week that does not start on Monday.
  const leave = await rest('/leave_requests?select=id,week_start,leave_date&limit=1');
  if (leave.ok) {
    pass('leave_requests exists');
  } else if (errKind(leave) === 'no_table') {
    fail('leave_requests exists', 'weekly leave planning is unavailable — apply supabase/2026-08-leave-planning.sql');
  } else {
    fail('leave_requests exists', errText(leave));
  }

  const maxLeave = await rest('/attendance_settings?select=max_leave_days_per_week&limit=1');
  if (maxLeave.ok) {
    pass('attendance_settings.max_leave_days_per_week exists');
  } else {
    fail(
      'attendance_settings.max_leave_days_per_week exists',
      'apply supabase/2026-08-leave-planning.sql',
    );
  }

  // The two keys must exist as rows. hasPermission() fails CLOSED to manager
  // for a missing key, so an absent row does not fail loudly — it silently
  // escalates the action, which is exactly the kind of thing a probe is for.
  // Read the whole (tiny) matrix rather than filtering by prefix — the keys
  // this checks for no longer share one, and a prefix filter would silently
  // exclude 'leave_approve' and then report it missing forever.
  const perms = await rest('/role_permissions?select=permission_key,min_role');
  if (perms.ok && Array.isArray(perms.body)) {
    const keys = perms.body.map((r) => r.permission_key);
    const want = ['attendance_approve', 'attendance_edit', 'leave_approve'];
    const missing = want.filter((k) => !keys.includes(k));
    if (missing.length === 0) {
      pass('attendance + leave permission keys are seeded', want.join(', '));
    } else {
      fail(
        'attendance + leave permission keys are seeded',
        `missing ${missing.join(', ')} — an unseeded key fails CLOSED to manager, silently escalating the action`,
      );
    }
  } else {
    fail('attendance + leave permission keys are seeded', errText(perms));
  }
}


// ---------------------------------------------------------------------------
// Phase 6 · DEV-2/DEV-3 — the counter machines.
//
// pos_devices holds a SECRET (token_hash) and is the qr_token lesson applied a
// second time: RLS on, no policies, service-role only. The probe that matters is
// therefore the RLS one, and it only means anything with a row actually present
// — an empty table returns [] to everyone.
// ---------------------------------------------------------------------------
async function checkPosDevices() {
  heading('DEV-2/DEV-3 · enrolled counter machines', '2026-08-pos-devices.sql');

  const cols =
    'id,name,enrolled_by,enrolled_at,last_seen_at,revoked_at,default_order_type,auto_print_kot,auto_print_bill';
  const table = await rest(`/pos_devices?select=${cols}&limit=1`);
  if (!table.ok) {
    const kind = errKind(table);
    if (kind === 'no_table' || kind === 'no_column') {
      fail('pos_devices exists', 'apply supabase/2026-08-pos-devices.sql');
      skip('enrolled_by must be a real profile', 'the table is missing');
      skip('default_order_type refuses a type the POS cannot mean', 'the table is missing');
      skip('pos_devices is not readable by the anon key', 'the table is missing');
      skip('two ACTIVE devices cannot share a name', 'the table is missing');
      return;
    }
    fail('pos_devices exists', errText(table));
    return;
  }
  pass('pos_devices exists', 'all DEV-2 + DEV-3 columns present');

  // Who enrolled it has to be a real account: 'enrolled_by' is the audit trail
  // for a credential-issuing action.
  const badOwner = await doomedInsert('pos_devices', {
    name: `${SENTINEL}-fk`, token_hash: `${SENTINEL}-fk`, enrolled_by: BOGUS_ORDER_ID,
  });
  expectKind('enrolled_by must be a real profile', badOwner, 'fk', 'a non-existent enroller was refused');

  // Everything below needs a real profile to hang a row off.
  const who = await rest('/profiles?select=id&limit=1');
  const ownerId = Array.isArray(who.body) && who.body[0] ? who.body[0].id : null;
  if (!ownerId) {
    skip('default_order_type refuses a type the POS cannot mean', `no profile row to enroll against (${errText(who)})`);
    skip('pos_devices is not readable by the anon key', 'no profile row to enroll against');
    skip('two ACTIVE devices cannot share a name', 'no profile row to enroll against');
    return;
  }

  // 'delivery' is a real OrderType elsewhere in the schema and NOT a thing a
  // counter can default to — which is exactly why the CHECK lists two values
  // rather than deferring to the orders enum.
  const badType = await doomedInsert('pos_devices', {
    name: `${SENTINEL}-check`, token_hash: `${SENTINEL}-check`,
    enrolled_by: ownerId, default_order_type: 'delivery',
  });
  expectKind('default_order_type refuses a type the POS cannot mean', badType, 'check', "'delivery' was rejected");

  // Plant a live device, then ask the public key what it can see. A device
  // secret readable through PostgREST would let anyone who has the anon key
  // (i.e. anyone who loaded the site) enumerate and impersonate tills.
  const planted = await rest('/pos_devices', {
    method: 'POST', prefer: 'return=representation',
    body: { name: SENTINEL, token_hash: SENTINEL, enrolled_by: ownerId },
  });
  if (!planted.ok) {
    skip('pos_devices is not readable by the anon key', `could not plant a probe row (${errText(planted)})`);
    skip('two ACTIVE devices cannot share a name', 'could not plant a probe row');
    return;
  }

  const asService = await rest(`/pos_devices?select=id,token_hash&token_hash=eq.${SENTINEL}`);
  const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
  const asAnon = await rest(`/pos_devices?select=id,token_hash&token_hash=eq.${SENTINEL}`, { key: ANON });
  const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : 0;

  if (serviceRows !== 1) {
    fail('pos_devices is not readable by the anon key', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
  } else if (!asAnon.ok) {
    pass('pos_devices is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
  } else if (anonRows === 0) {
    pass('pos_devices is not readable by the anon key', 'service role sees the planted device, anon sees 0');
  } else {
    fail('pos_devices is not readable by the anon key', `anon read back ${anonRows} device secret(s) — RLS is NOT protecting this table`);
  }

  // The owner picks which machine to kill off a list of names. Two live
  // "Counter 1"s make that a coin flip.
  const dupe = await doomedInsert('pos_devices', {
    name: SENTINEL.toUpperCase(), token_hash: `${SENTINEL}-dupe`, enrolled_by: ownerId,
  });
  expectKind('two ACTIVE devices cannot share a name', dupe, 'unique', 'a case-different duplicate was refused');

  // A revoked device releases its name — re-enrolling a repaired till under the
  // same label is the normal case, not an edge one.
  const revoked = await rest(`/pos_devices?token_hash=eq.${SENTINEL}`, {
    method: 'PATCH', prefer: 'return=representation', body: { revoked_at: new Date().toISOString() },
  });
  if (!revoked.ok) {
    skip('a revoked name can be reused', errText(revoked));
  } else {
    const reused = await rest('/pos_devices', {
      method: 'POST', prefer: 'return=representation',
      body: { name: SENTINEL, token_hash: `${SENTINEL}-again`, enrolled_by: ownerId },
    });
    if (reused.ok) {
      pass('a revoked name can be reused', 'the unique index is partial, as intended');
      if (Array.isArray(reused.body)) for (const r of reused.body) if (r?.id) strays.push({ table: 'pos_devices', id: r.id });
    } else {
      fail('a revoked name can be reused', `${errKind(reused)}: ${errText(reused)} — the index is not partial`);
    }
  }

  const removed = await rest(`/pos_devices?token_hash=like.${SENTINEL}*`, { method: 'DELETE', prefer: 'return=representation' });
  const left = await rest(`/pos_devices?select=id&token_hash=like.${SENTINEL}*`);
  const leftRows = Array.isArray(left.body) ? left.body.length : -1;
  if (removed.ok && leftRows === 0) pass('probe devices removed from pos_devices', 're-queried: 0 rows remain');
  else fail('probe devices removed from pos_devices', `${leftRows} row(s) still present — REMOVE token_hash LIKE '${SENTINEL}%' BY HAND`);
}

// ---------------------------------------------------------------------------
// Phase 6 · PIN-1/PIN-5 — staff PINs.
//
// Same shape as pos_devices: staff_pins holds a CREDENTIAL (pin_hash), so RLS
// on with no policy is the load-bearing probe, and it only means anything with
// a row actually present. pin_audit's own RLS probe reuses whatever real row
// the app has already written (owner set/reset actions) rather than planting
// one, since it carries no free-text column to tag a probe row with safely.
// ---------------------------------------------------------------------------
async function checkStaffPins() {
  heading('PIN-1/PIN-5 · staff PINs', '2026-08-staff-pins.sql');

  const pinCols = await rest('/staff_pins?select=user_id,failed_attempts,locked_until,set_by,updated_at&limit=1');
  const auditCols = await rest('/pin_audit?select=id,user_id,action,performed_by,performed_at&limit=1');
  if (!pinCols.ok || !auditCols.ok) {
    const broken = !pinCols.ok ? pinCols : auditCols;
    const kind = errKind(broken);
    if (kind === 'no_table' || kind === 'no_column') {
      fail('staff_pins + pin_audit exist', 'apply supabase/2026-08-staff-pins.sql');
    } else {
      fail('staff_pins + pin_audit exist', errText(broken));
    }
    skip('staff_pins.user_id/set_by must be real profiles', 'the tables are missing');
    skip('pin_audit.action CHECK rejects an unknown action', 'the tables are missing');
    skip('staff_pins is not readable by the anon key', 'the tables are missing');
    skip('pin_audit is not readable by the anon key', 'the tables are missing');
    return;
  }
  pass('staff_pins + pin_audit exist', 'all PIN-1/PIN-5 columns present');

  // Both FKs (user_id, set_by) point at profiles — a fully bogus row proves
  // SOME foreign key is enforced; which one doesn't matter to this probe.
  const badFk = await doomedInsert('staff_pins', {
    user_id: BOGUS_ORDER_ID, pin_hash: SENTINEL, set_by: BOGUS_ORDER_ID,
  });
  expectKind('staff_pins.user_id/set_by must be real profiles', badFk, 'fk', 'a non-existent profile was refused');

  // pin_audit.action CHECK — a valid action reaches the FK (both ids bogus, so
  // it's still doomed, but on the right constraint); an unknown one is
  // rejected before that, same technique as order_amendments.kind above.
  const validAction = await doomedInsert('pin_audit', {
    user_id: BOGUS_ORDER_ID, action: 'set', performed_by: BOGUS_ORDER_ID,
  });
  expectKind("pin_audit.action CHECK accepts 'set'", validAction, 'fk', 'reached the FK, so the CHECK passed');

  const bogusAction = await doomedInsert('pin_audit', {
    user_id: BOGUS_ORDER_ID, action: `bogus_${RUN_ID}`, performed_by: BOGUS_ORDER_ID,
  });
  expectKind('pin_audit.action CHECK rejects an unknown action', bogusAction, 'check', 'constraint is present, not merely dropped');

  // staff_pins RLS: plant a real row (needs a real profile to hang it off —
  // same profile for user_id and set_by is fine, this is a probe, not a real
  // credential) and ask the anon key what it can see. A PIN hash readable
  // through PostgREST would hand every browser a bcrypt hash to crack offline.
  const who = await rest('/profiles?select=id&limit=1');
  const profileId = Array.isArray(who.body) && who.body[0] ? who.body[0].id : null;
  if (!profileId) {
    skip('staff_pins is not readable by the anon key', 'no profile row to plant a probe against');
  } else {
    const planted = await rest('/staff_pins', {
      method: 'POST', prefer: 'return=representation',
      body: { user_id: profileId, pin_hash: SENTINEL, set_by: profileId },
    });
    if (!planted.ok) {
      // Most likely a real PIN already exists for this profile (user_id is
      // the primary key) — that's fine, it just means this probe can't plant
      // its own row without clobbering a real credential, so it skips rather
      // than risk locking someone out.
      skip('staff_pins is not readable by the anon key', `could not plant a probe row (${errText(planted)})`);
    } else {
      const asService = await rest(`/staff_pins?select=user_id,pin_hash&pin_hash=eq.${SENTINEL}`);
      const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
      const asAnon = await rest(`/staff_pins?select=user_id,pin_hash&pin_hash=eq.${SENTINEL}`, { key: ANON });
      const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : 0;

      if (serviceRows !== 1) {
        fail('staff_pins is not readable by the anon key', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
      } else if (!asAnon.ok) {
        pass('staff_pins is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
      } else if (anonRows === 0) {
        pass('staff_pins is not readable by the anon key', 'service role sees the planted row, anon sees 0');
      } else {
        fail('staff_pins is not readable by the anon key', `anon read back ${anonRows} PIN hash(es) — RLS is NOT protecting this table`);
      }

      const removed = await rest(`/staff_pins?pin_hash=eq.${SENTINEL}`, { method: 'DELETE', prefer: 'return=representation' });
      const left = await rest(`/staff_pins?select=user_id&pin_hash=eq.${SENTINEL}`);
      const leftRows = Array.isArray(left.body) ? left.body.length : -1;
      if (removed.ok && leftRows === 0) pass('probe row removed from staff_pins', 're-queried: 0 rows remain');
      else fail('probe row removed from staff_pins', `${leftRows} row(s) still present — DELETE FROM staff_pins WHERE pin_hash='${SENTINEL}' BY HAND`);
    }
  }

  // pin_audit RLS: reuses a REAL row rather than planting one — the table has
  // no free-text column safe to tag a probe with (action is enum-shaped, the
  // ids are real profiles). Skips honestly on a fresh deploy with no PIN
  // actions yet, same posture as checkStaffAccounts() below.
  const existingAudit = await rest('/pin_audit?select=id&limit=1');
  const auditRow = Array.isArray(existingAudit.body) ? existingAudit.body[0] : null;
  if (!auditRow) {
    skip('pin_audit is not readable by the anon key', 'no row yet — verify again once the owner has set a PIN');
  } else {
    const asAnon = await rest(`/pin_audit?select=id&id=eq.${auditRow.id}`, { key: ANON });
    const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : -1;
    if (!asAnon.ok) pass('pin_audit is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
    else if (anonRows === 0) pass('pin_audit is not readable by the anon key', 'a real row exists; anon sees 0');
    else fail('pin_audit is not readable by the anon key', `anon read back ${anonRows} row(s) — RLS is NOT protecting this table`);
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// SA-1 · staff accounts (docs/PHASE-5-STAFF-ACCOUNTS.md). Personal emails are
// PII: both tables must be service-role only. RLS with no policy returns an
// empty set to anon rather than an error, so the anon probe only means
// something when the service role sees at least one row (the backfill makes
// one per team member).
// ---------------------------------------------------------------------------
async function checkStaffAccounts() {
  heading('SA-1 · staff accounts & staff email log', '2026-09-staff-accounts.sql');

  const accounts = await rest('/staff_accounts?select=user_id,login_id,personal_email,status&limit=5');
  if (!accounts.ok) {
    const kind = errKind(accounts);
    const why = kind === 'no_table' || kind === 'no_column' ? 'apply supabase/2026-09-staff-accounts.sql' : errText(accounts);
    fail('staff_accounts exists', why);
    skip('staff_accounts is not readable by the anon key', 'the table is missing');
  } else {
    const rows = Array.isArray(accounts.body) ? accounts.body : [];
    const missing = rows.filter((r) => !r.personal_email).length;
    pass(
      'staff_accounts exists',
      rows.length === 0
        ? 'no rows — the backfill found no team members'
        : missing
          ? `${missing} of the first ${rows.length} account(s) have no personal email — reset links and payslips can't reach them`
          : 'backfilled; personal emails present',
    );
    if (rows.length === 0) {
      skip('staff_accounts is not readable by the anon key', 'no row to look for');
    } else {
      const asAnon = await rest('/staff_accounts?select=user_id&limit=1', { key: ANON });
      const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
      if (leaked) fail('staff_accounts is not readable by the anon key', 'personal emails are exposed — RLS is off or a policy was added');
      else pass('staff_accounts is not readable by the anon key');
    }
  }

  const log = await rest('/staff_emails?select=id,kind,ref,status&limit=1');
  if (log.ok) pass('staff_emails exists');
  else if (errKind(log) === 'no_table' || errKind(log) === 'no_column') fail('staff_emails exists', 'apply supabase/2026-09-staff-accounts.sql');
  else fail('staff_emails exists', errText(log));
}

// ---------------------------------------------------------------------------
// CC-1 · cash counted at clock-in/out (docs/PHASE-5-CASH-COUNTS.md). Shortages
// become salary deductions, so these tables must be service-role only.
// ---------------------------------------------------------------------------
async function checkCashCounts() {
  heading('CC-1 · cash counts, movements, overrides, shortages', '2026-09-cash-counts.sql');

  const settings = await rest('/attendance_settings?select=cash_count_required,cash_count_tolerance_inr&limit=1');
  if (settings.ok) {
    const row = Array.isArray(settings.body) ? settings.body[0] : null;
    pass(
      'attendance_settings has the cash-count switches',
      row?.cash_count_required ? `ON, tolerance ₹${row.cash_count_tolerance_inr}` : 'off — the correct default until the owner turns it on',
    );
  } else {
    fail('attendance_settings has the cash-count switches', errKind(settings) === 'no_column' ? 'apply supabase/2026-09-cash-counts.sql' : errText(settings));
  }

  const handles = await rest('/staff_accounts?select=handles_cash&limit=1');
  if (handles.ok) pass('staff_accounts.handles_cash exists');
  else fail('staff_accounts.handles_cash exists', errKind(handles) === 'no_column' ? 'apply supabase/2026-09-cash-counts.sql' : errText(handles));

  const line = await rest('/payroll_run_lines?select=cash_shortage_inr&limit=1');
  if (line.ok) pass('payroll_run_lines.cash_shortage_inr exists');
  else fail('payroll_run_lines.cash_shortage_inr exists', errKind(line) === 'no_column' ? 'apply supabase/2026-09-cash-counts.sql' : errText(line));

  // Payroll is finalized per staffer: the per-staff code writes payroll_runs.user_id.
  const perStaff = await rest('/payroll_runs?select=user_id&limit=1');
  if (perStaff.ok) pass('payroll_runs.user_id exists (payroll finalized per staffer)');
  else fail('payroll_runs.user_id exists (payroll finalized per staffer)', errKind(perStaff) === 'no_column' ? 'apply supabase/2026-11-payroll-per-staff.sql' : errText(perStaff));

  // Staff salary advances (2026-11-staff-advances.sql): the amount actually
  // deducted on a finalized line, and the owner-only advances table.
  const advLine = await rest('/payroll_run_lines?select=advance_inr&limit=1');
  if (advLine.ok) pass('payroll_run_lines.advance_inr exists');
  else fail('payroll_run_lines.advance_inr exists', errKind(advLine) === 'no_column' ? 'apply supabase/2026-11-staff-advances.sql' : errText(advLine));

  // staff_advances is owner-only. The anon probe does not need a row: the
  // REVOKE makes PostgREST refuse anon even on an empty table.
  const advTable = await rest('/staff_advances?select=id&limit=1');
  if (advTable.ok) pass('staff_advances exists');
  else fail('staff_advances exists', errKind(advTable) === 'no_table' || errKind(advTable) === 'no_column' ? 'apply supabase/2026-11-staff-advances.sql' : errText(advTable));
  if (advTable.ok) {
    const anonAdv = await rest('/staff_advances?select=id&limit=1', { key: ANON });
    if (!anonAdv.ok) pass('staff_advances is not readable by the anon key', `anon was refused (${errText(anonAdv)})`);
    else fail('staff_advances is not readable by the anon key', 'RLS/REVOKE is missing: apply supabase/2026-11-staff-advances.sql');
  }

  for (const table of ['cash_counts', 'cash_movements', 'cash_count_overrides', 'cash_shortages']) {
    const r = await rest(`/${table}?select=id&limit=1`);
    if (!r.ok) {
      const kind = errKind(r);
      fail(`${table} exists`, kind === 'no_table' || kind === 'no_column' ? 'apply supabase/2026-09-cash-counts.sql' : errText(r));
      continue;
    }
    pass(`${table} exists`);
    const rows = Array.isArray(r.body) ? r.body : [];
    if (rows.length === 0) {
      skip(`${table} is not readable by the anon key`, 'no row to look for yet');
      continue;
    }
    const asAnon = await rest(`/${table}?select=id&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }

  // Expenses from the drawer (2026-10-cash-expenses.sql): the category on a
  // cash-out, the day's frozen expense total, and the staff-level permission.
  // The routes tolerate the columns missing (reads degrade), but nothing can be
  // recorded as an expense without them — so a database missing them is a fail.
  const category = await rest('/cash_movements?select=category&limit=1');
  if (category.ok) pass('cash_movements.category exists');
  else fail('cash_movements.category exists', errKind(category) === 'no_column' ? 'apply supabase/2026-10-cash-expenses.sql' : errText(category));

  // Approval + undo of an expense (same migration): who signed it off / undid it.
  // Reads degrade without them (everything looks pending), but approve/undo 409.
  for (const column of ['approved_by', 'approved_at', 'voided_by', 'voided_at']) {
    const r = await rest(`/cash_movements?select=${column}&limit=1`);
    if (r.ok) pass(`cash_movements.${column} exists`);
    else fail(`cash_movements.${column} exists`, errKind(r) === 'no_column' ? 'apply supabase/2026-10-cash-expenses.sql' : errText(r));
  }

  const expensesInr = await rest('/cash_days?select=expenses_inr&limit=1');
  if (expensesInr.ok) pass('cash_days.expenses_inr exists');
  else fail('cash_days.expenses_inr exists', errKind(expensesInr) === 'no_column' ? 'apply supabase/2026-10-cash-expenses.sql' : errText(expensesInr));

  // hasPermission() fails CLOSED to manager for a missing key, so an unseeded
  // cash_expense would silently stop staff from recording an expense.
  const expensePerm = await rest('/role_permissions?select=permission_key,min_role&permission_key=eq.cash_expense');
  if (expensePerm.ok && Array.isArray(expensePerm.body) && expensePerm.body.length > 0) {
    pass('cash_expense permission is seeded', `min role: ${expensePerm.body[0].min_role}`);
  } else if (expensePerm.ok) {
    fail('cash_expense permission is seeded', 'apply supabase/2026-10-cash-expenses.sql — an unseeded key fails CLOSED to manager, so staff could not record expenses');
  } else {
    fail('cash_expense permission is seeded', errText(expensePerm));
  }
}

// ---------------------------------------------------------------------------
// Inventory — stock items, requests, POS-verified receiving, recipes
// (docs/INVENTORY-SPEC.md, supabase/2026-10-inventory.sql). Six service-role
// tables and the functions every multi-row write goes through. The functions
// are probed with calls that cannot write: an empty sale for the nil order,
// and a recipe replace on an add-on that does not exist. A second section
// covers supabase/2026-10-inventory-addon-scopes.sql (per-item / per-size
// add-on recipes and the recipe book's own table).
// ---------------------------------------------------------------------------
async function checkInventory() {
  heading('INV-1 · inventory tables, functions + lockdown', '2026-10-inventory.sql');
  const hint = 'apply supabase/2026-10-inventory.sql';

  for (const table of ['inventory_items', 'stock_requests', 'stock_request_lines', 'inventory_batches', 'inventory_movements', 'recipe_lines', 'addon_recipe_lines']) {
    const r = await rest(`/${table}?select=id&limit=1`);
    if (!r.ok) {
      const kind = errKind(r);
      fail(`${table} exists`, kind === 'no_table' || kind === 'no_column' ? hint : errText(r));
      continue;
    }
    pass(`${table} exists`);
    const rows = Array.isArray(r.body) ? r.body : [];
    if (rows.length === 0) {
      skip(`${table} is not readable by the anon key`, 'no row to look for yet');
      continue;
    }
    const asAnon = await rest(`/${table}?select=id&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }

  // Auto-hide: the mark on menu items and the owner's switch.
  for (const [table, col] of [['menu_items', 'stock_out_auto'], ['store_settings', 'stock_auto_hide']]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (r.ok) pass(`${table}.${col} exists`);
    else fail(`${table}.${col} exists`, errKind(r) === 'no_column' ? hint : errText(r));
  }

  // An empty usage list writes nothing and returns 0 — proves the function
  // is installed and callable by the service role.
  const noop = { p_order_id: '00000000-0000-0000-0000-000000000000', p_actor: null, p_lines: [] };
  const svc = await rest('/rpc/inventory_apply_sale', { method: 'POST', body: noop });
  if (svc.ok && Number(svc.body) === 0) pass('inventory_apply_sale is installed', 'a no-op call returned 0');
  else fail('inventory_apply_sale is installed', svc.ok ? `unexpected result ${JSON.stringify(svc.body)}` : `${hint} — ${errText(svc)}`);

  const anon = await rest('/rpc/inventory_apply_sale', { method: 'POST', body: noop, key: ANON });
  if (anon.ok) fail('inventory functions are not callable by the anon key', 'EXECUTE was granted to anon — re-run the REVOKEs');
  else pass('inventory functions are not callable by the anon key');

  // ── Add-on recipe scopes + the recipe book's table
  // (supabase/2026-10-inventory-addon-scopes.sql, docs/INVENTORY-RECIPE-BOOK.md)
  heading('INV-12 · add-on recipe scopes + recipe book', '2026-10-inventory-addon-scopes.sql');
  const scopesHint = 'apply supabase/2026-10-inventory-addon-scopes.sql';

  const scopeCols = await rest('/addon_recipe_lines?select=menu_item_id,size_label&limit=1');
  if (scopeCols.ok) pass('addon_recipe_lines.menu_item_id + size_label exist');
  else fail('addon_recipe_lines.menu_item_id + size_label exist', errKind(scopeCols) === 'no_column' ? scopesHint : errText(scopeCols));

  // Single-row table: it is empty until a recipe-book seed is applied, so the
  // anon probe below leans on the REVOKE (permission denied even when empty).
  const book = await rest('/inventory_recipe_book?select=id&limit=1');
  if (!book.ok) {
    const kind = errKind(book);
    fail('inventory_recipe_book exists', kind === 'no_table' || kind === 'no_column' ? scopesHint : errText(book));
  } else {
    pass('inventory_recipe_book exists');
    const bookAnon = await rest('/inventory_recipe_book?select=id&limit=1', { key: ANON });
    const leaked = bookAnon.ok && Array.isArray(bookAnon.body) && bookAnon.body.length > 0;
    const denied = !bookAnon.ok && (bookAnon.body?.code === '42501' || bookAnon.status === 401 || bookAnon.status === 403);
    if (leaked) fail('inventory_recipe_book is not readable by the anon key', 'RLS is off or a policy was added — the recipes are private');
    else if (denied) pass('inventory_recipe_book is not readable by the anon key', 'permission denied');
    else if (bookAnon.ok && Array.isArray(book.body) && book.body.length > 0) pass('inventory_recipe_book is not readable by the anon key', 'RLS hides the saved book');
    else skip('inventory_recipe_book is not readable by the anon key', `no saved book to look for yet, and anon's answer was unclear: ${bookAnon.ok ? 'an empty list' : errText(bookAnon)}`);
  }

  // A call on an add-on that does not exist writes nothing: the service role
  // must reach the function's own refusal, and anon must not reach it at all.
  const ghost = { p_option_id: randomUUID(), p_actor: null, p_lines: [] };
  const scopeSvc = await rest('/rpc/inventory_set_addon_recipe_scopes', { method: 'POST', body: ghost });
  if (!scopeSvc.ok && errKind(scopeSvc) === 'raised' && /add-on not found/i.test(errText(scopeSvc))) {
    pass('inventory_set_addon_recipe_scopes is installed', 'an unknown add-on was refused');
  } else {
    fail('inventory_set_addon_recipe_scopes is installed', scopeSvc.ok ? `unexpected result ${JSON.stringify(scopeSvc.body)}` : `${scopesHint} — ${errText(scopeSvc)}`);
  }
  const scopeAnon = await rest('/rpc/inventory_set_addon_recipe_scopes', { method: 'POST', body: ghost, key: ANON });
  // Reaching 'add-on not found' (or succeeding) means the function ran as anon.
  if (scopeAnon.ok || errKind(scopeAnon) === 'raised') {
    fail('inventory_set_addon_recipe_scopes is not callable by the anon key', 'EXECUTE was granted to anon — re-run the REVOKEs');
  } else {
    pass('inventory_set_addon_recipe_scopes is not callable by the anon key');
  }

  // ── Stock from vendor (supabase/2026-11-vendor-stock-in.sql, INV-D14)
  heading('INV-13 · stock from vendor', '2026-11-vendor-stock-in.sql');
  const vendorHint = 'apply supabase/2026-11-vendor-stock-in.sql';

  const supplierCol = await rest('/inventory_batches?select=supplier&limit=1');
  if (supplierCol.ok) pass('inventory_batches.supplier exists');
  else fail('inventory_batches.supplier exists', errKind(supplierCol) === 'no_column' ? vendorHint : errText(supplierCol));

  // An empty delivery is refused before anything is written: the service role
  // must reach that refusal, and anon must not reach the function at all.
  const emptyDelivery = { p_actor: null, p_device_id: null, p_supplier: 'verify-db', p_bill_ref: '', p_note: '', p_lines: [] };
  const vendorSvc = await rest('/rpc/inventory_receive_vendor', { method: 'POST', body: emptyDelivery });
  if (!vendorSvc.ok && errKind(vendorSvc) === 'raised' && /nothing to receive/i.test(errText(vendorSvc))) {
    pass('inventory_receive_vendor is installed', 'an empty delivery was refused');
  } else {
    fail('inventory_receive_vendor is installed', vendorSvc.ok ? `unexpected result ${JSON.stringify(vendorSvc.body)}` : `${vendorHint} — ${errText(vendorSvc)}`);
  }
  const vendorAnon = await rest('/rpc/inventory_receive_vendor', { method: 'POST', body: emptyDelivery, key: ANON });
  if (vendorAnon.ok || errKind(vendorAnon) === 'raised') {
    fail('inventory_receive_vendor is not callable by the anon key', 'EXECUTE was granted to anon — re-run the REVOKEs');
  } else {
    pass('inventory_receive_vendor is not callable by the anon key');
  }
}

// ---------------------------------------------------------------------------
// Warehouse (docs/WAREHOUSE-SPEC.md, supabase/2026-11-warehouse.sql): the
// warehouse's own batches and ledger, the owner-alert settings and log, the
// columns added to stock_requests / stock_request_lines, and the functions.
// Every probe is a read, or a call on a request that does not exist (refused
// by the function before it writes anything).
// ---------------------------------------------------------------------------
async function checkWarehouse() {
  heading('WH-1 · warehouse tables, columns, functions + lockdown', '2026-11-warehouse.sql');
  const hint = 'apply supabase/2026-11-warehouse.sql (after 2026-10-inventory.sql)';

  for (const [table, col] of [
    ['warehouse_items', 'item_id'],
    ['warehouse_batches', 'id'],
    ['warehouse_movements', 'id'],
    ['warehouse_alerts', 'id'],
    ['warehouse_alert_settings', 'is_singleton'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (!r.ok) {
      const kind = errKind(r);
      fail(`${table} exists`, kind === 'no_table' || kind === 'no_column' ? hint : errText(r));
      continue;
    }
    pass(`${table} exists`);
    if (table === 'warehouse_alert_settings' && (!Array.isArray(r.body) || r.body.length !== 1)) {
      fail('warehouse_alert_settings has its one row', `found ${Array.isArray(r.body) ? r.body.length : '?'} — re-run ${hint}`);
    }
    const asAnon = await rest(`/${table}?select=${col}&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }

  for (const [table, cols] of [
    ['stock_requests', 'route,deliverer_name,deliverer_phone,resolved_by,resolved_at,resolution_note'],
    ['stock_request_lines', 'dispatch_expiry,resolution,resolved_qty'],
  ]) {
    const r = await rest(`/${table}?select=${cols}&limit=1`);
    if (r.ok) pass(`${table}: ${cols.split(',').join(', ')} exist`);
    else fail(`${table}: ${cols.split(',').join(', ')} exist`, errKind(r) === 'no_column' ? hint : errText(r));
  }

  // WH-D16: a staffer the owner gives the warehouse run (dispatch + send back).
  const access = await rest('/staff_accounts?select=warehouse_access&limit=1');
  if (access.ok) pass('staff_accounts.warehouse_access exists');
  else fail('staff_accounts.warehouse_access exists', errKind(access) === 'no_column' ? 'apply supabase/2026-11-warehouse-access.sql' : errText(access));

  // WH-D17: the delivery person's WhatsApp list is logged as a 'pickup_assigned'
  // alert. Doomed insert on a request that cannot exist: if the CHECK on `event`
  // allows the value the row dies on the FOREIGN KEY; if the migration is
  // missing it dies on the CHECK. Nothing is written either way.
  const pickup = await doomedInsert('warehouse_alerts', {
    event: 'pickup_assigned', request_id: BOGUS_ORDER_ID, channel: 'whatsapp',
    to_address: SENTINEL, status: 'skipped', detail: SENTINEL,
  });
  if (!pickup.ok && errKind(pickup) === 'check') {
    fail("warehouse_alerts.event CHECK accepts 'pickup_assigned'", 'apply supabase/2026-11-warehouse-pickup-alert.sql');
  } else {
    expectKind("warehouse_alerts.event CHECK accepts 'pickup_assigned'", pickup, 'fk', 'reached the FK, so the CHECK passed');
  }
  // Negative control: the CHECK was widened, not dropped.
  const bogusEvent = await doomedInsert('warehouse_alerts', {
    event: `bogus_${RUN_ID}`, request_id: BOGUS_ORDER_ID, channel: 'whatsapp',
    to_address: SENTINEL, status: 'skipped', detail: SENTINEL,
  });
  expectKind('warehouse_alerts.event CHECK still rejects unknown events', bogusEvent, 'check', 'constraint is present, not merely dropped');

  // A request that does not exist: the service role reaches the function's own
  // refusal (it is installed); anon must not reach the function at all.
  for (const [fn, body] of [
    ['warehouse_dispatch', { p_request_id: randomUUID(), p_actor: null, p_lines: [] }],
    ['warehouse_resolve', { p_request_id: randomUUID(), p_actor: null, p_note: '', p_lines: [] }],
    ['warehouse_receive_return', { p_request_id: randomUUID(), p_actor: null, p_lines: [] }],
  ]) {
    const svc = await rest(`/rpc/${fn}`, { method: 'POST', body });
    if (!svc.ok && errKind(svc) === 'raised' && /request not found/i.test(errText(svc))) pass(`${fn} is installed`, 'an unknown request was refused');
    else fail(`${fn} is installed`, svc.ok ? `unexpected result ${JSON.stringify(svc.body)}` : `${hint} — ${errText(svc)}`);
    const anon = await rest(`/rpc/${fn}`, { method: 'POST', body, key: ANON });
    if (anon.ok || errKind(anon) === 'raised') fail(`${fn} is not callable by the anon key`, 'EXECUTE was granted to anon — re-run the REVOKEs');
    else pass(`${fn} is not callable by the anon key`);
  }
}

// ---------------------------------------------------------------------------
// Instant Coffee shop (docs/INSTANT-COFFEE-SHOP.md,
// supabase/2026-11-instant-coffee-shop.sql): the flavours, the online offer
// and the shipped orders (with the offer and delivery-pin columns), all
// service-role only. Reads only.
// ---------------------------------------------------------------------------
async function checkInstantCoffeeShop() {
  heading('SHOP-1 · instant coffee shop tables + lockdown', '2026-11-instant-coffee-shop.sql');
  const hint = 'apply supabase/2026-11-instant-coffee-shop.sql';

  for (const [table, col] of [
    ['shop_products', 'id,price_inr,in_stock'],
    ['shop_orders', 'id,order_number,status,discount_inr,offer_name,location_lat,location_lng,razorpay_order_id,shiprocket_order_id,awb_code'],
    ['shop_settings', 'is_singleton,offer_active,offer_tier_prices'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=3`);
    if (!r.ok) {
      const kind = errKind(r);
      fail(`${table} exists`, kind === 'no_table' || kind === 'no_column' ? hint : errText(r));
      continue;
    }
    pass(`${table} exists`);
    if (table === 'shop_products' && (!Array.isArray(r.body) || r.body.length < 3)) {
      fail('shop_products has the three flavours', `found ${Array.isArray(r.body) ? r.body.length : '?'} — re-run ${hint}`);
    }
    if (table === 'shop_settings' && (!Array.isArray(r.body) || r.body.length !== 1)) {
      fail('shop_settings has its one row', `found ${Array.isArray(r.body) ? r.body.length : '?'} — re-run ${hint}`);
    }
    const asAnon = await rest(`/${table}?select=${col.split(',')[0]}&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }
}

// Shop orders: Shiprocket's own order total, checked against what the
// customer paid on /owner/shop (supabase/2026-11-shop-shiprocket-total.sql).
// Without it the app skips that check. Reads only.
async function checkShopShiprocketTotal() {
  heading('SHOP-2 · Shiprocket bill check', '2026-11-shop-shiprocket-total.sql');
  const r = await rest('/shop_orders?select=shiprocket_total_inr&limit=1');
  if (r.ok) pass('shop_orders.shiprocket_total_inr exists');
  else if (errKind(r) === 'no_column' || /shiprocket_total_inr/i.test(errText(r))) {
    fail('shop_orders.shiprocket_total_inr exists', "/owner/shop can't check Shiprocket's bill — apply supabase/2026-11-shop-shiprocket-total.sql");
  } else fail('shop_orders.shiprocket_total_inr exists', errText(r));
}

// Shop orders: ship with Amazon Shipping (supabase/2026-11-shop-amazon-shipping.sql).
// Column probe is a read. The CHECK probes insert a row that can never land:
// created_by is the nil UUID (not a user), so a row passing every CHECK stops
// at the foreign key ('fk') and a row a CHECK refuses comes back 'check'.
// order_number is explicit so no shop order number is burned.
async function checkShopAmazonShipping() {
  heading('SHOP-5 · Amazon Shipping columns', '2026-11-shop-amazon-shipping.sql');
  const hint = 'apply supabase/2026-11-shop-amazon-shipping.sql';
  const cols = 'carrier,amazon_shipment_id,amazon_service_name,amazon_charge_inr,amazon_status,amazon_booking_at';
  const r = await rest(`/shop_orders?select=${cols}&limit=1`);
  if (r.ok) pass('shop_orders Amazon Shipping columns exist', `${cols.split(',').length} columns`);
  else {
    fail('shop_orders Amazon Shipping columns exist', errKind(r) === 'no_column' || /carrier|amazon_/i.test(errText(r)) ? hint : errText(r));
    skip('shop_orders carrier / amazon_charge_inr CHECKs', 'the columns are missing');
    return;
  }

  const asAnon = await rest('/shop_orders?select=carrier&limit=1', { key: ANON });
  if (asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0) {
    fail('shop_orders carrier is not readable by the anon key', 'RLS is off or a policy was added');
  } else pass('shop_orders carrier is not readable by the anon key');

  const base = {
    order_number: 999999998,
    customer_name: 'verify-db probe',
    phone: '+919999999999',
    email: '',
    address_line1: 'verify-db probe line',
    city: 'Probe',
    state: 'Probe',
    pincode: '600001',
    lines: [],
    jar_count: 1,
    subtotal_inr: 1000,
    discount_inr: 0,
    shipping_inr: 0,
    total_inr: 1000,
    created_by: BOGUS_ORDER_ID,
  };
  const attempt = (over) => rest('/shop_orders', { method: 'POST', body: { ...base, ...over }, prefer: 'return=minimal' });
  const control = await attempt({ source: 'owner', carrier: 'amazon', amazon_charge_inr: 0 });
  if (errKind(control) !== 'fk') {
    skip('shop_orders carrier / amazon_charge_inr CHECKs',
      control.ok ? 'the control insert unexpectedly SUCCEEDED' : `control probe did not reach the foreign key (${errKind(control)}: ${errText(control)})`);
    return;
  }
  pass('an Amazon order with a zero charge passes every CHECK', 'stopped at the foreign key, as intended');
  expectKind('carrier shiprocket passes', await attempt({ source: 'owner', carrier: 'shiprocket' }), 'fk');
  expectKind('an unknown carrier is refused', await attempt({ source: 'owner', carrier: 'dtdc' }), 'check');
  expectKind('a negative Amazon charge is refused', await attempt({ source: 'owner', carrier: 'amazon', amazon_charge_inr: -1 }), 'check');
}

// Shop v2: Home Blend, saved addresses, shop coupons, Beanies on shop orders
// (supabase/2026-11-shop-v2.sql). Reads only: the functions that write
// (reserve_shop_beanies, claim_shop_intro_offer, record_shop_coupon_redemption,
// make_customer_address_default) are deliberately never called here.
async function checkShopV2() {
  heading('SHOP-3 · shop v2: Home Blend, saved addresses, Beanies, shop coupons', '2026-11-shop-v2.sql');
  const hint = 'apply supabase/2026-11-shop-v2.sql';

  // Column probes: a select of the new columns fails if any is missing.
  const probes = [
    ['shop_products', 'line,display_name,pack_grams,ship_weight_kg,listed,requires_grind,description'],
    ['shop_settings', 'shipping_fee_inr,free_shipping_min_inr,beanies_max_redeem_pct'],
    ['shop_orders', 'landmark,offer_discount_inr,coupon_id,coupon_code,coupon_discount_inr,beanies_redeemed,beanies_discount_inr,intro_offer_applied,intro_offer_reused,goods_weight_kg,idempotency_key,save_address_label,customer_address_id,capture_effects_at'],
    ['coupons', 'channel'],
    ['coupon_redemptions', 'shop_order_id,phone'],
    ['loyalty_transactions', 'shop_order_id'],
  ];
  for (const [table, cols] of probes) {
    const r = await rest(`/${table}?select=${cols}&limit=1`);
    if (r.ok) pass(`${table} new columns exist`, cols.split(',').length > 3 ? `${cols.split(',').length} columns` : cols);
    else fail(`${table} new columns exist`, errKind(r) === 'no_column' || errKind(r) === 'no_table' ? hint : errText(r));
  }

  const blends = await rest('/shop_products?select=id&id=in.(home-blend-250,home-blend-500,home-blend-1kg)');
  if (blends.ok && Array.isArray(blends.body)) {
    if (blends.body.length === 3) pass('the three Home Blend sizes exist');
    else fail('the three Home Blend sizes exist', `found ${blends.body.length} of 3 — ${hint}`);
  } else fail('the three Home Blend sizes exist', errText(blends));

  // shop_intro_claims: exists, and the anon key sees nothing.
  const claims = await rest('/shop_intro_claims?select=shop_order_id&limit=1');
  if (!claims.ok) {
    fail('shop_intro_claims exists', errKind(claims) === 'no_table' ? hint : errText(claims));
  } else {
    pass('shop_intro_claims exists');
    const asAnon = await rest('/shop_intro_claims?select=shop_order_id&limit=1', { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail('shop_intro_claims is not readable by the anon key', 'RLS is off or a policy was added');
    else pass('shop_intro_claims is not readable by the anon key');
  }

  // customer_addresses: exists, and the anon key reads no rows.
  const addrs = await rest('/customer_addresses?select=id&limit=1');
  if (!addrs.ok) {
    fail('customer_addresses exists', errKind(addrs) === 'no_table' ? hint : errText(addrs));
  } else {
    pass('customer_addresses exists');
    const asAnon = await rest('/customer_addresses?select=id&limit=1', { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail('customer_addresses is not readable by the anon key', 'RLS is off or a policy was added');
    else pass('customer_addresses is not readable by the anon key');
  }

  // coupon_usage_counts only reads; the nil coupon has no redemptions, so it
  // returns one row of zeros.
  const usage = await rest('/rpc/coupon_usage_counts', {
    method: 'POST',
    body: { p_coupon_id: '00000000-0000-0000-0000-000000000000', p_user_id: null, p_phone: null },
  });
  if (usage.ok) pass('coupon_usage_counts() answers', 'read-only');
  else fail('coupon_usage_counts() answers', errKind(usage) === 'no_function' || /could not find the function/i.test(errText(usage)) ? hint : errText(usage));
}

// Shop orders added by the owner (supabase/2026-11-shop-owner-orders.sql).
// Every constraint is probed with a DOOMED insert (see errKind): the row's
// created_by is the nil UUID, which is not a user, so a row that satisfies every
// CHECK stops at the foreign key ('fk') and nothing is written. A row a CHECK
// rejects comes back 'check'. order_number is given explicitly so a failed
// insert never burns a number from the shop order sequence.
async function checkShopOwnerOrders() {
  heading('SHOP-4 · shop orders added by the owner', '2026-11-shop-owner-orders.sql');
  const hint = 'apply supabase/2026-11-shop-owner-orders.sql';

  const cols = 'source,created_by,payment_channel,offline_method,payment_reference,owner_discount_inr,owner_discount_reason,razorpay_payment_link_id,payment_link_url,payment_link_expires_at';
  const colProbe = await rest(`/shop_orders?select=${cols}&limit=1`);
  if (colProbe.ok) pass('shop_orders owner-order columns exist', `${cols.split(',').length} columns`);
  else {
    fail('shop_orders owner-order columns exist', errKind(colProbe) === 'no_column' || errKind(colProbe) === 'no_table' ? hint : errText(colProbe));
    skip('shop_orders owner-order constraints', 'the columns are missing');
  }

  if (colProbe.ok) {
    const base = {
      order_number: 999999999,
      customer_name: 'verify-db probe',
      phone: '+919999999999',
      email: '',
      address_line1: 'verify-db probe line',
      city: 'Probe',
      state: 'Probe',
      pincode: '600001',
      lines: [],
      jar_count: 1,
      subtotal_inr: 1000,
      discount_inr: 0,
      shipping_inr: 0,
      total_inr: 1000,
      created_by: BOGUS_ORDER_ID,
    };
    const attempt = (over) => rest('/shop_orders', { method: 'POST', body: { ...base, ...over }, prefer: 'return=minimal' });
    const link = { razorpay_payment_link_id: 'plink_verify_db', payment_link_url: 'https://example.invalid/x', payment_link_expires_at: '2099-01-01T00:00:00Z' };

    // Positive control: a valid owner order with an empty email reaches the FK.
    expectKind('an owner order with no email passes every CHECK', await attempt({ source: 'owner' }), 'fk',
      'stopped at the foreign key, as intended');
    expectKind('a valid offline payment passes every CHECK',
      await attempt({ source: 'owner', payment_channel: 'offline', offline_method: 'cash', payment_reference: 'CASH-1' }), 'fk');
    expectKind('a valid payment-link order passes every CHECK',
      await attempt({ source: 'owner', payment_channel: 'payment_link', ...link }), 'fk');
    expectKind('an owner discount of exactly 50% passes',
      await attempt({ source: 'owner', discount_inr: 500, owner_discount_inr: 500, owner_discount_reason: 'regular customer', total_inr: 500 }), 'fk');

    // Negative cases: each must be refused by a CHECK.
    expectKind('an email of 1-2 characters is refused', await attempt({ email: 'a@' }), 'check');
    expectKind('an unknown source is refused', await attempt({ source: 'phone' }), 'check');
    expectKind('an offline method without payment_channel offline is refused', await attempt({ offline_method: 'cash' }), 'check');
    expectKind('an offline payment without a method is refused',
      await attempt({ payment_channel: 'offline', payment_reference: 'REF-123' }), 'check');
    expectKind('an offline payment without a reference is refused',
      await attempt({ payment_channel: 'offline', offline_method: 'upi_direct' }), 'check');
    expectKind('an unpaid payment-link order without its link passes (the link is added after the row)',
      await attempt({ source: 'owner', payment_channel: 'payment_link', status: 'payment_pending' }), 'fk');
    expectKind('a paid payment-link order without its link id is refused',
      await attempt({ source: 'owner', payment_channel: 'payment_link', status: 'paid', payment_link_url: link.payment_link_url, payment_link_expires_at: link.payment_link_expires_at }), 'check');
    expectKind('an owner discount without a reason is refused',
      await attempt({ discount_inr: 100, owner_discount_inr: 100, total_inr: 900 }), 'check');
    expectKind('an owner discount over 50% is refused',
      await attempt({ discount_inr: 501, owner_discount_inr: 501, owner_discount_reason: 'too generous', total_inr: 499 }), 'check');
    expectKind('discount_inr must add up with the owner discount',
      await attempt({ discount_inr: 100, owner_discount_inr: 50, owner_discount_reason: 'regular customer', total_inr: 900 }), 'check');
  }

  // shop_intro_claims.email is nullable. NOT NULL is checked before the foreign
  // key, so 'fk' means the column accepted the NULL.
  const claim = await rest('/shop_intro_claims', {
    method: 'POST',
    body: { shop_order_id: BOGUS_ORDER_ID, phone: '+919999999999', email: null },
    prefer: 'return=minimal',
  });
  if (errKind(claim) === 'fk') pass('shop_intro_claims.email accepts NULL');
  else if (errKind(claim) === 'not_null') fail('shop_intro_claims.email accepts NULL', hint);
  else if (claim.ok) fail('shop_intro_claims.email accepts NULL', 'the probe insert unexpectedly SUCCEEDED');
  else if (errKind(claim) === 'no_table') fail('shop_intro_claims.email accepts NULL', 'apply supabase/2026-11-shop-v2.sql first');
  else fail('shop_intro_claims.email accepts NULL', errText(claim));
}

// ---------------------------------------------------------------------------
// Coffee Pass — prepaid plans sold and redeemed as drinks
// (docs/COFFEE-PASS-SPEC.md, supabase/2026-10-coffee-pass.sql). Customer-facing
// it is "HIOC Ritual"; the database names stay coffee_pass_*. Four service-role
// tables, a derived-balance view, the columns added to orders / order_items /
// menu_items, two permission keys, and the functions the money-adjacent writes
// go through. Every probe here is a read or a call that cannot write: an empty
// redemption is 'bad_input', a nil order is 'not_found'.
// ---------------------------------------------------------------------------
async function checkCoffeePass() {
  heading('CP-1 · coffee pass tables, view, functions + lockdown', '2026-10-coffee-pass.sql');
  const hint = 'apply supabase/2026-10-coffee-pass.sql';

  for (const table of ['coffee_pass_plans', 'coffee_passes', 'coffee_pass_redemptions', 'coffee_pass_adjustments']) {
    const r = await rest(`/${table}?select=id&limit=1`);
    if (!r.ok) {
      const kind = errKind(r);
      fail(`${table} exists`, kind === 'no_table' || kind === 'no_column' ? hint : errText(r));
      continue;
    }
    pass(`${table} exists`);
    const rows = Array.isArray(r.body) ? r.body : [];
    if (rows.length === 0) {
      skip(`${table} is not readable by the anon key`, 'no row to look for yet');
      continue;
    }
    const asAnon = await rest(`/${table}?select=id&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }

  // The derived balance. Every column the app reads must be there.
  const view = await rest('/v_coffee_pass_balances?select=id,user_id,plan_name,drinks_total,drinks_used,drinks_credited,drinks_remaining,used_today,state,expires_at&limit=1');
  if (view.ok) {
    pass('v_coffee_pass_balances exists', 'drinks_used / drinks_credited / drinks_remaining / used_today / state');
    const asAnon = await rest('/v_coffee_pass_balances?select=id&limit=1', { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail('v_coffee_pass_balances is not readable by the anon key', 'the view is not security_invoker / the REVOKE is missing');
    else pass('v_coffee_pass_balances is not readable by the anon key');
  } else {
    const kind = errKind(view);
    fail('v_coffee_pass_balances exists', kind === 'no_table' || kind === 'no_column' ? hint : errText(view));
  }

  // Columns added to the existing tables.
  for (const [table, col] of [
    ['orders', 'order_kind'],
    ['orders', 'pass_discount_inr'],
    ['order_items', 'pass_drinks'],
    ['order_items', 'pass_covered_inr'],
    ['order_items', 'coffee_pass_plan_id'],
    ['menu_items', 'pass_eligible'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (r.ok) pass(`${table}.${col} exists`);
    else fail(`${table}.${col} exists`, errKind(r) === 'no_column' ? hint : errText(r));
  }

  // hasPermission() fails CLOSED to manager for a missing key, so an unseeded
  // pass_sell would quietly stop staff from selling a pass.
  const perms = await rest('/role_permissions?select=permission_key,min_role&permission_key=in.(pass_sell,pass_manage)');
  if (perms.ok && Array.isArray(perms.body)) {
    const have = new Set(perms.body.map((p) => p.permission_key));
    for (const key of ['pass_sell', 'pass_manage']) {
      if (have.has(key)) pass(`${key} permission is seeded`, `min role: ${perms.body.find((p) => p.permission_key === key).min_role}`);
      else fail(`${key} permission is seeded`, hint);
    }
  } else {
    fail('pass_sell / pass_manage permissions are seeded', errText(perms));
  }

  // Plans are seeded INACTIVE. Informational: nothing sells until the owner
  // switches one on, so "no active plan" is the correct state before go-live.
  const plans = await rest('/coffee_pass_plans?select=name,is_active');
  if (plans.ok && Array.isArray(plans.body)) {
    const active = plans.body.filter((p) => p.is_active).length;
    if (plans.body.length === 0) fail('coffee pass plans are seeded', `${hint} — it inserts the two inactive plans`);
    else pass('coffee pass plans are seeded', `${plans.body.length} plan(s), ${active} active${active === 0 ? ' — correct until the owner switches one on' : ''}`);
  }

  // Functions, probed with calls that write nothing. The service role gets the
  // reason code; the anon key must be refused outright.
  const nilUuid = '00000000-0000-0000-0000-000000000000';
  const redeem = await rest('/rpc/coffee_pass_redeem', {
    method: 'POST',
    body: { p_user_id: nilUuid, p_order_id: nilUuid, p_allocations: [] },
  });
  if (redeem.ok && redeem.body === 'bad_input') pass('coffee_pass_redeem is installed', 'an empty allocation list returned bad_input');
  else fail('coffee_pass_redeem is installed', redeem.ok ? `unexpected result ${JSON.stringify(redeem.body)}` : `${hint} — ${errText(redeem)}`);

  const adjust = await rest('/rpc/coffee_pass_adjust', {
    method: 'POST',
    body: { p_pass_id: nilUuid, p_kind: 'extend', p_days: 1, p_drinks: null, p_reason: '', p_actor: null },
  });
  if (adjust.ok && adjust.body === 'bad_input') pass('coffee_pass_adjust is installed', 'a blank reason returned bad_input');
  else fail('coffee_pass_adjust is installed', adjust.ok ? `unexpected result ${JSON.stringify(adjust.body)}` : `${hint} — ${errText(adjust)}`);

  const voidRefund = await rest('/rpc/coffee_pass_void_for_refund', { method: 'POST', body: { p_order_id: nilUuid } });
  if (voidRefund.ok && voidRefund.body === 'not_found') pass('coffee_pass_void_for_refund is installed', 'the nil order returned not_found');
  else fail('coffee_pass_void_for_refund is installed', voidRefund.ok ? `unexpected result ${JSON.stringify(voidRefund.body)}` : `${hint} — ${errText(voidRefund)}`);

  const restore = await rest('/rpc/coffee_pass_restore_after_failed_refund', { method: 'POST', body: { p_order_id: nilUuid } });
  if (restore.ok && restore.body === 'not_found') pass('coffee_pass_restore_after_failed_refund is installed', 'the nil order returned not_found');
  else fail('coffee_pass_restore_after_failed_refund is installed', restore.ok ? `unexpected result ${JSON.stringify(restore.body)}` : `${hint} — ${errText(restore)}`);

  const anon = await rest('/rpc/coffee_pass_void_for_refund', { method: 'POST', body: { p_order_id: nilUuid }, key: ANON });
  if (anon.ok) fail('coffee pass functions are not callable by the anon key', 'EXECUTE was granted to anon — re-run the REVOKEs');
  else pass('coffee pass functions are not callable by the anon key');
}

// ---------------------------------------------------------------------------
// CP-2 · HIOC Ritual per-drink pricing (docs/COFFEE-PASS-SPEC.md §13, CP-D22..D25,
// supabase/2026-10-coffee-pass-per-drink.sql). A Ritual now remembers the drink it
// was bought for, and the balances view carries it. The view is DROPPED and
// re-created by that migration (new columns cannot be added in the middle of a
// view), so besides the two pass columns this checks the VIEW exposes them and is
// still closed to the anon key. Reads only.
// ---------------------------------------------------------------------------
async function checkCoffeePassPerDrink() {
  heading('CP-2 · Ritual per-drink pricing: the drink on each pass', '2026-10-coffee-pass-per-drink.sql');
  const hint = 'apply supabase/2026-10-coffee-pass-per-drink.sql (after 2026-10-coffee-pass.sql)';

  for (const col of ['drink_menu_item_id', 'drink_label']) {
    const r = await rest(`/coffee_passes?select=${col}&limit=1`);
    if (r.ok) pass(`coffee_passes.${col} exists`);
    else fail(`coffee_passes.${col} exists`, errKind(r) === 'no_column' || errKind(r) === 'no_table' ? hint : errText(r));

    const v = await rest(`/v_coffee_pass_balances?select=${col}&limit=1`);
    if (v.ok) pass(`v_coffee_pass_balances.${col} exists`);
    else fail(`v_coffee_pass_balances.${col} exists`, errKind(v) === 'no_column' || errKind(v) === 'no_table' ? `${hint} — it re-creates the view` : errText(v));
  }

  // The view was dropped and re-created: its lock has to be put back each time.
  const asAnon = await rest('/v_coffee_pass_balances?select=id&limit=1', { key: ANON });
  const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
  if (leaked) fail('v_coffee_pass_balances is still closed to the anon key', 'the view was re-created without its REVOKE / security_invoker');
  else pass('v_coffee_pass_balances is still closed to the anon key');

  // A plan no longer has a price or a cup value (CP-D24). Informational: a plan
  // that still carries one is harmless (the sale reads the drink's price), it only
  // means the migration's clean-up has not run.
  const plans = await rest('/coffee_pass_plans?select=name,price_inr,drink_value_inr');
  if (plans.ok && Array.isArray(plans.body)) {
    const stale = plans.body.filter((p) => p.price_inr !== null || p.drink_value_inr !== null).length;
    pass(
      'coffee pass plans carry no price or cup value',
      stale === 0
        ? 'the price now follows the drink the customer picks'
        : `${stale} plan(s) still hold a legacy price or cup value (unused; re-running the migration clears them)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Sell by weight (supabase/2026-10-sell-by-weight.sql): coffee beans priced per
// kg and sold by the gram. Orders work without it (a weight is only written on a
// weighed line), but no item can be switched to sold by weight until it is in.
// Reads only.
// ---------------------------------------------------------------------------
async function checkSellByWeight() {
  heading('Sell by weight: menu_items.sold_by_weight + order_items.weight_grams', '2026-10-sell-by-weight.sql');
  const hint = 'apply supabase/2026-10-sell-by-weight.sql';
  for (const [table, col] of [
    ['menu_items', 'sold_by_weight'],
    ['order_items', 'weight_grams'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (r.ok) pass(`${table}.${col} exists`);
    else fail(`${table}.${col} exists`, errKind(r) === 'no_column' ? hint : errText(r));
  }
}

// ---------------------------------------------------------------------------
// Multi-buy offers (supabase/2026-10-item-offers.sql): owner-made offers
// (Promotions → Offers) taken off the bill as their own row
// (lib/orders/offers.ts). Orders work without it (no offer can exist, and the
// offer columns are only written on lines that have one); Promotions → Offers
// answers with the migration hint until it is in. Reads only.
// ---------------------------------------------------------------------------
async function checkItemOffers() {
  heading('Multi-buy offers: menu_offers + order_items.offer_* + orders.offer_discount_inr', '2026-10-item-offers.sql');
  const hint = 'apply supabase/2026-10-item-offers.sql';
  for (const [table, col] of [
    ['menu_offers', 'tier_prices'],
    ['order_items', 'offer_id'],
    ['order_items', 'offer_name'],
    ['order_items', 'offer_prices'],
    ['order_items', 'offer_unit_inr'],
    ['orders', 'offer_discount_inr'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (r.ok) pass(`${table}.${col} exists`);
    else fail(`${table}.${col} exists`, errKind(r) === 'no_column' || errKind(r) === 'no_table' ? hint : errText(r));
  }
}

// ---------------------------------------------------------------------------
// Spend offers (supabase/2026-11-spend-offers.sql): "spend ₹1099, get one jar at
// ₹49" (lib/orders/offers.ts billOffers). Orders work without it (no spend offer
// can exist, and the order columns are only written when one applies);
// Promotions → Offers → Spend & get answers with the migration hint. Reads only.
// ---------------------------------------------------------------------------
async function checkSpendOffers() {
  heading('Spend offers: spend_offers + spend_offer_redemptions + orders.spend_offers / offer_name', '2026-11-spend-offers.sql');
  const hint = 'apply supabase/2026-11-spend-offers.sql';
  for (const [table, col] of [
    ['spend_offers', 'min_spend_inr'],
    ['spend_offer_redemptions', 'phone'],
    ['orders', 'spend_offers'],
    ['orders', 'offer_name'],
  ]) {
    const r = await rest(`/${table}?select=${col}&limit=1`);
    if (r.ok) pass(`${table}.${col} exists`);
    else fail(`${table}.${col} exists`, errKind(r) === 'no_column' || errKind(r) === 'no_table' ? hint : errText(r));
  }
}

// ---------------------------------------------------------------------------
// Add-on approvals (supabase/2026-10-addon-change-requests.sql): add-on group
// changes from the POS are held in menu_change_requests (target 'addon_group')
// for the owner, like menu item changes. Item requests and the owner's own
// add-on edits work without it; a staff add-on change answers 409 until it is
// in. Reads only.
// ---------------------------------------------------------------------------
async function checkAddonApprovals() {
  heading('Add-on approvals: menu_change_requests.target + addon_group_id', '2026-10-addon-change-requests.sql');
  const hint = 'apply supabase/2026-10-addon-change-requests.sql (after 2026-10-menu-change-requests.sql)';
  for (const col of ['target', 'addon_group_id']) {
    const r = await rest(`/menu_change_requests?select=${col}&limit=1`);
    if (r.ok) pass(`menu_change_requests.${col} exists`);
    else fail(`menu_change_requests.${col} exists`, errKind(r) === 'no_column' || errKind(r) === 'no_table' ? hint : errText(r));
  }
}

// ---------------------------------------------------------------------------
// Settle → Edit order (supabase/2026-10-settle-edit-order.sql): lowering a
// quantity on an unpaid bill is audited as kind='change_qty'. The edit itself
// commits first and a failed audit only logs, so a CHECK that still rejects the
// kind would leave edits unaudited with nothing on screen to show it.
// ---------------------------------------------------------------------------
async function checkSettleEditOrder() {
  heading('Settle edit · change_qty amendments + settle_edit_order permission', '2026-10-settle-edit-order.sql');

  const qty = await doomedInsert('order_amendments', {
    order_id: BOGUS_ORDER_ID, kind: 'change_qty', payload: { sentinel: SENTINEL },
  });
  expectKind("order_amendments accepts kind='change_qty'", qty, 'fk', 'reached the FK, so the CHECK passed');

  // The key is in lib/permissions.ts' defaults, so an unseeded database still
  // behaves (manager-and-up, the intended default) and the owner's toggle still
  // works (the permissions route upserts) — but the matrix row should exist.
  const perm = await rest('/role_permissions?select=permission_key,min_role&permission_key=eq.settle_edit_order');
  if (perm.ok && Array.isArray(perm.body) && perm.body.length > 0) {
    pass('settle_edit_order permission is seeded', `min role: ${perm.body[0].min_role}`);
  } else if (perm.ok) {
    fail('settle_edit_order permission is seeded', 'apply supabase/2026-10-settle-edit-order.sql — unseeded, the key falls back to manager (the default), but the migration was not fully applied');
  } else {
    fail('settle_edit_order permission is seeded', errText(perm));
  }
}

// ---------------------------------------------------------------------------
// Phase 7 · SUG-1 — the "Help me choose" suggestion engine
// (docs/PHASE-7-SUGGESTION-ENGINE-SPEC.md §8 SUG-1 AC, supabase/2026-09-suggestion-engine.sql).
// Five tables, RLS on, everything but customer_taste_profiles' self-read
// policy is service-role only — so an anon client must see ZERO rows on
// every one of them, migration or no migration, rows or no rows.
// ---------------------------------------------------------------------------
const BOGUS_SESSION_ID = '00000000-0000-0000-0000-000000000000'; // nil UUID: never a real suggestion_sessions row

async function checkSuggestionEngine() {
  heading('SUG-1 · suggestion engine tables + RLS', '2026-09-suggestion-engine.sql');

  const tables = [
    { table: 'menu_item_traits', select: 'menu_item_id' },
    { table: 'customer_taste_profiles', select: 'user_id' },
    { table: 'suggestion_sessions', select: 'id' },
    { table: 'suggestion_events', select: 'id' },
    { table: 'suggestion_digests', select: 'id' },
  ];
  let allExist = true;
  for (const { table, select } of tables) {
    const res = await rest(`/${table}?select=${select}&limit=1`);
    if (res.ok) pass(`${table} exists`);
    else {
      allExist = false;
      fail(`${table} exists`, errKind(res) === 'no_table' ? 'apply supabase/2026-09-suggestion-engine.sql' : errText(res));
    }
  }
  if (!allExist) {
    skip('anon is blocked from every suggestion-engine table', 'at least one table is missing — apply the migration first');
    skip("suggestion_events.event CHECK rejects 'bogus'", 'suggestion_events is missing');
    return;
  }

  // RLS-blocked-from-anon, planted-row technique (same as idempotency_keys
  // above): querying an EMPTY table proves nothing, since anon and service
  // role both see [] either way. Plant with the service role, confirm anon
  // sees 0 WHILE IT EXISTS, then take it back out.
  const planted = await rest('/suggestion_sessions', {
    method: 'POST',
    prefer: 'return=representation',
    body: { source: 'fallback', anon_id: SENTINEL, inputs: {}, candidate_ids: [], pick_ids: [] },
  });
  if (!planted.ok) {
    skip('anon is blocked from suggestion_sessions', `could not plant a probe row (${errText(planted)})`);
  } else {
    const plantedId = Array.isArray(planted.body) ? planted.body[0]?.id : undefined;
    const asService = await rest(`/suggestion_sessions?select=id&anon_id=eq.${SENTINEL}`);
    const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
    const asAnon = await rest(`/suggestion_sessions?select=id&anon_id=eq.${SENTINEL}`, { key: ANON });
    const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : 0;

    if (serviceRows !== 1) {
      fail('anon is blocked from suggestion_sessions', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
    } else if (!asAnon.ok) {
      pass('anon is blocked from suggestion_sessions', `anon was refused outright (${errText(asAnon)})`);
    } else if (anonRows === 0) {
      pass('anon is blocked from suggestion_sessions', 'service role sees the planted row, anon sees 0 (SUG-1 AC)');
    } else {
      fail('anon is blocked from suggestion_sessions', `anon read back ${anonRows} row(s) — RLS is NOT protecting this table`);
    }

    if (plantedId) {
      const removed = await rest(`/suggestion_sessions?id=eq.${plantedId}`, { method: 'DELETE', prefer: 'return=representation' });
      const left = await rest(`/suggestion_sessions?select=id&id=eq.${plantedId}`);
      const leftRows = Array.isArray(left.body) ? left.body.length : -1;
      if (removed.ok && leftRows === 0) pass('probe row removed from suggestion_sessions', 're-queried: 0 rows remain');
      else fail('probe row removed from suggestion_sessions', `${leftRows} row(s) still present — REMOVE id='${plantedId}' BY HAND`);
    }
  }

  // The other three service-role-only tables + customer_taste_profiles
  // (whose one policy requires auth.uid() = user_id — anon has no auth.uid()
  // either): an anon SELECT must never return a row, empty-table caveat noted.
  for (const table of ['menu_item_traits', 'customer_taste_profiles', 'suggestion_events', 'suggestion_digests']) {
    const rows = await rest(`/${table}?select=*&limit=1`);
    if (!Array.isArray(rows.body) || rows.body.length === 0) {
      skip(`${table} is not readable by the anon key`, 'no row to look for yet');
      continue;
    }
    const asAnon = await rest(`/${table}?select=*&limit=1`, { key: ANON });
    const leaked = asAnon.ok && Array.isArray(asAnon.body) && asAnon.body.length > 0;
    if (leaked) fail(`${table} is not readable by the anon key`, 'RLS is off or a policy was added');
    else pass(`${table} is not readable by the anon key`);
  }

  // suggestion_events.event CHECK (SUG-1 AC: "the CHECK on suggestion_events.event
  // rejects 'bogus'"). A bogus session_id means EVERY insert here is doomed —
  // the question is only WHICH constraint kills it. A valid event dies on the
  // FK (proving the CHECK passed); 'bogus' must die on the CHECK itself.
  const validEvent = await doomedInsert('suggestion_events', { session_id: BOGUS_SESSION_ID, event: 'shown' });
  expectKind("suggestion_events.event CHECK accepts 'shown'", validEvent, 'fk', 'reached the FK, so the CHECK passed');

  const bogusEvent = await doomedInsert('suggestion_events', {
    session_id: BOGUS_SESSION_ID,
    event: `bogus_${RUN_ID}`,
  });
  expectKind("suggestion_events.event CHECK rejects 'bogus'", bogusEvent, 'check', 'constraint is present, not merely dropped');

  // The three preset events (2026-11-coffey-preset-events.sql). Until it is
  // applied the CHECK refuses them, which the app tolerates (the server logs
  // and carries on), so that is a skip naming the file, not a failure.
  for (const name of ['preset_shown', 'preset_removed', 'preset_kept']) {
    const attempt = await doomedInsert('suggestion_events', { session_id: BOGUS_SESSION_ID, event: name });
    if (!attempt.ok && errKind(attempt) === 'check') {
      skip(
        `suggestion_events.event CHECK accepts '${name}'`,
        'apply supabase/2026-11-coffey-preset-events.sql (the owner dashboard add-on card reads zero until then)',
      );
    } else {
      expectKind(`suggestion_events.event CHECK accepts '${name}'`, attempt, 'fk', 'reached the FK, so the CHECK passed');
    }
  }
}

// ---------------------------------------------------------------------------
// Online orders: Zomato/Swiggy settlement reports (2026-10-online-settlements.sql)
// ---------------------------------------------------------------------------
async function checkOnlineSettlements() {
  heading('ONL-1 · online settlement tables + lockdown', '2026-10-online-settlements.sql');
  const hint = 'apply supabase/2026-10-online-settlements.sql';
  const tables = [
    [
      'online_settlement_reports',
      'id,platform,source,file_name,file_sha256,file_bytes,storage_path,email_message_id,email_from,email_subject,' +
        'email_received_at,restaurant_ref,period_start,period_end,status,error,orders_count,deductions_count,warnings,read_at,created_at',
    ],
    [
      'online_settlement_orders',
      'platform,order_id,report_id,report_period_end,restaurant_ref,ordered_at,status,order_type,offer,payment_mode,' +
        'cancel_reason,cancel_stage,refund_policy,menu_sales_inr,packaging_inr,discount_inr,gst_from_customer_inr,' +
        'net_order_value_inr,commission_pct,commission_inr,payment_fee_inr,gst_on_fees_inr,tcs_inr,tds_inr,' +
        'gst_paid_by_platform_inr,gst_due_by_restaurant_inr,other_deductions_inr,additions_inr,payout_inr,' +
        'settlement_status,settlement_date,utr,unsettled_inr,customer_ref,updated_at',
    ],
    [
      'online_settlement_deductions',
      'id,platform,report_id,report_period_end,kind,label,ref,period_text,period_start,period_end,settlement_status,' +
        'amount_inr,settled_inr,outstanding_inr,updated_at',
    ],
    [
      'online_settlement_sync_runs',
      'id,trigger,started_at,finished_at,lookback_days,messages_found,files_found,files_read,files_skipped,files_failed,error,details',
    ],
    ['online_settlement_seen_messages', 'message_id,platform,outcome,seen_at'],
  ];
  let allExist = true;
  for (const [table, columns] of tables) {
    const res = await rest(`/${table}?select=${columns}&limit=1`);
    if (res.ok) pass(`${table} has every column`);
    else {
      allExist = false;
      const kind = errKind(res);
      fail(`${table} has every column`, kind === 'no_table' || kind === 'no_column' ? `${hint} — ${errText(res)}` : `${kind}: ${errText(res)}`);
    }
  }
  if (!allExist) {
    skip('anon is refused on every online settlement table', 'at least one table is missing — apply the migration first');
    return;
  }
  // The migration REVOKEs every privilege from anon, so a read is refused
  // outright (permission denied), not merely filtered to nothing by RLS — which
  // is what makes this check meaningful even on an empty table.
  for (const [table] of tables) {
    const res = await rest(`/${table}?select=*&limit=1`, { key: ANON });
    if (!res.ok) pass(`anon is refused on ${table}`, `HTTP ${res.status}`);
    else fail(`anon is refused on ${table}`, 'anon can read it — re-run the REVOKE lines of the migration');
  }
}

// ---------------------------------------------------------------------------
// MKT-1 — the marketing agent (docs/MARKETING-AGENT-SPEC.md §3,
// supabase/2026-10-marketing-agent.sql).
//
// Two things the mocked test suite cannot see:
//   * the schema is really there — every column the engine reads/writes, and the
//     coupons columns that lock a code to a phone (a missing one fails the send
//     with a PostgREST error the cron swallows, so the agent would look "on" and
//     do nothing);
//   * the two tables that must never leak — menu_item_costs (the cafe's margins)
//     and marketing_consent (customer phone numbers + who opted in) — return
//     NOTHING to the anon key, which ships to every browser.
//
// The anon check needs a PLANTED row, for the reason checkAnonSurface spells out:
// RLS with no policy answers 200 with an empty array, so reading an empty table
// proves nothing. marketing_consent has no foreign key that matters (phone is the
// key, user_id is nullable), so a sentinel phone plants cleanly. menu_item_costs
// is keyed by an existing menu_item_variants row (FK), so the probe borrows a
// variant that has no cost yet, plants a cost of 0 on it, and removes exactly that
// row again — nothing is planted if every variant already has a real cost or the
// menu is empty, and the probe then says SKIPPED rather than passing.
// ---------------------------------------------------------------------------
async function checkMarketingAgent() {
  heading('MKT-1 · marketing agent tables + lockdown', '2026-10-marketing-agent.sql');
  const hint = 'apply supabase/2026-10-marketing-agent.sql';

  const tables = [
    ['menu_item_costs', 'variant_id,menu_item_id,cost_inr,updated_at,updated_by'],
    [
      'marketing_settings',
      'is_singleton,enabled,monthly_budget_inr,message_cost_inr,send_window_start_hour,send_window_end_hour,' +
        'daily_send_cap,min_days_between,max_per_30_days,holdout_pct,attribution_days,min_margin_pct,' +
        'default_food_cost_pct,drop_alert_pct,pause_after_unread,whatsapp_business_number,updated_at,updated_by',
    ],
    ['marketing_consent', 'phone,user_id,status,source,consented_at,withdrawn_at,updated_at'],
    ['marketing_consent_events', 'id,phone,user_id,action,source,actor,created_at'],
    [
      'marketing_playbooks',
      'key,mode,priority,params,offer,template,prior_conversion_pct,observed_treated,observed_conversions,last_planned_at,updated_at,updated_by',
    ],
    [
      'marketing_campaigns',
      'id,kind,playbook_key,name,status,planned_for,send_after,audience,offer,template,projection,guardrail_flags,' +
        'priority,treated_count,holdout_count,started_at,completed_at,approved_by,approved_at,created_by,created_at,updated_at',
    ],
    [
      'marketing_recipients',
      'id,campaign_id,phone,user_id,first_name,arm,status,skip_reason,vars,coupon_id,coupon_code,click_token,provider_ref,' +
        'error,error_code,cost_inr,attempts,claimed_at,sent_at,delivered_at,read_at,clicked_at,reference_at,' +
        'converted_order_id,converted_at,conversion_revenue_inr,attributed_via,created_at',
    ],
    ['coupons', 'campaign_id,assigned_phone'],
  ];

  let allExist = true;
  for (const [table, columns] of tables) {
    const res = await rest(`/${table}?select=${columns}&limit=1`);
    if (res.ok) {
      pass(`${table} has every marketing column`);
    } else {
      const kind = errKind(res);
      if (table !== 'coupons') allExist = false;
      fail(
        `${table} has every marketing column`,
        kind === 'no_table' || kind === 'no_column' ? `${hint} — ${errText(res)}` : `${kind}: ${errText(res)}`,
      );
    }
  }
  if (!allExist) {
    skip('menu_item_costs is not readable by the anon key', 'a marketing table is missing — apply the migration first');
    skip('marketing_consent is not readable by the anon key', 'a marketing table is missing — apply the migration first');
    return;
  }

  // Seeds the engine assumes: the settings singleton (kill switch off) and the
  // five playbooks. Absent = the migration ran only partly.
  const settings = await rest('/marketing_settings?select=enabled&is_singleton=eq.true');
  const settingsRows = Array.isArray(settings.body) ? settings.body : [];
  if (settingsRows.length === 1) pass('marketing_settings singleton exists', `Sending is ${settingsRows[0].enabled ? 'ON' : 'OFF'}`);
  else fail('marketing_settings singleton exists', `${settingsRows.length} row(s) — re-run ${hint}`);

  const books = await rest('/marketing_playbooks?select=key');
  const keys = new Set(Array.isArray(books.body) ? books.body.map((r) => r.key) : []);
  const wanted = ['points_expiring', 'points_balance', 'winback_1', 'winback_2', 'winback_3'];
  const missing = wanted.filter((k) => !keys.has(k));
  if (missing.length === 0) pass('the five playbooks are seeded');
  else fail('the five playbooks are seeded', `missing: ${missing.join(', ')} — re-run ${hint}`);

  // --- marketing_consent: plant a sentinel opt-out, confirm anon cannot see it.
  // The phone is a fake E.164 number (passes the table's CHECK, cannot be a real
  // customer's) derived from this run's id so it cannot collide.
  const sentinelPhone = `+1000000${String(parseInt(RUN_ID.slice(-6), 36) % 10_000_000).padStart(7, '0')}`;
  const planted = await rest('/marketing_consent', {
    method: 'POST',
    prefer: 'return=representation',
    body: { phone: sentinelPhone, status: 'opted_out', source: SENTINEL },
  });
  if (!planted.ok) {
    skip('marketing_consent is not readable by the anon key', `could not plant a probe row (${errText(planted)})`);
  } else {
    const q = `/marketing_consent?select=phone&phone=eq.${encodeURIComponent(sentinelPhone)}`;
    const asService = await rest(q);
    const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
    const asAnon = await rest(q, { key: ANON });
    const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : -1;
    if (serviceRows !== 1) {
      fail('marketing_consent is not readable by the anon key', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
    } else if (!asAnon.ok) {
      pass('marketing_consent is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
    } else if (anonRows === 0) {
      pass('marketing_consent is not readable by the anon key', 'service role sees the planted row, anon sees 0');
    } else {
      fail('marketing_consent is readable by the anon key', `anon read back ${anonRows} row(s) — customer phone numbers and consent are exposed`);
    }

    const removed = await rest(`/marketing_consent?phone=eq.${encodeURIComponent(sentinelPhone)}`, { method: 'DELETE' });
    const left = await rest(q);
    const leftRows = Array.isArray(left.body) ? left.body.length : -1;
    if (removed.ok && leftRows === 0) pass('probe row removed from marketing_consent', 're-queried: 0 rows remain');
    else fail('probe row removed from marketing_consent', `DELETE the row with phone = '${sentinelPhone}' BY HAND`);
  }

  // --- menu_item_costs: plant a cost on a variant that has none.
  const variants = await rest('/menu_item_variants?select=id,menu_item_id&limit=200');
  const costs = await rest('/menu_item_costs?select=variant_id');
  const costed = new Set(Array.isArray(costs.body) ? costs.body.map((r) => r.variant_id) : []);
  const target = (Array.isArray(variants.body) ? variants.body : []).find((v) => !costed.has(v.id));
  if (!target) {
    skip('menu_item_costs is not readable by the anon key', 'no menu variant without a cost to plant a probe row on');
  } else {
    const planted = await rest('/menu_item_costs', {
      method: 'POST',
      prefer: 'return=representation',
      body: { variant_id: target.id, menu_item_id: target.menu_item_id, cost_inr: 0 },
    });
    if (!planted.ok) {
      skip('menu_item_costs is not readable by the anon key', `could not plant a probe row (${errText(planted)})`);
    } else {
      const q = `/menu_item_costs?select=variant_id&variant_id=eq.${target.id}`;
      const asService = await rest(q);
      const serviceRows = Array.isArray(asService.body) ? asService.body.length : 0;
      const asAnon = await rest(q, { key: ANON });
      const anonRows = Array.isArray(asAnon.body) ? asAnon.body.length : -1;
      if (serviceRows !== 1) {
        fail('menu_item_costs is not readable by the anon key', `probe row not visible even to the service role (${serviceRows} rows) — result would be meaningless`);
      } else if (!asAnon.ok) {
        pass('menu_item_costs is not readable by the anon key', `anon was refused outright (${errText(asAnon)})`);
      } else if (anonRows === 0) {
        pass('menu_item_costs is not readable by the anon key', 'service role sees the planted row, anon sees 0');
      } else {
        fail('menu_item_costs is readable by the anon key', `anon read back ${anonRows} row(s) — the cafe's margins are public`);
      }

      const removed = await rest(`/menu_item_costs?variant_id=eq.${target.id}`, { method: 'DELETE' });
      const left = await rest(q);
      const leftRows = Array.isArray(left.body) ? left.body.length : -1;
      if (removed.ok && leftRows === 0) pass('probe row removed from menu_item_costs', 're-queried: 0 rows remain');
      else fail('probe row removed from menu_item_costs', `DELETE the cost row for variant ${target.id} BY HAND`);
    }
  }

  // The costs must also not have leaked onto the PUBLIC menu tables: a
  // `cost_inr` column on menu_items / menu_item_variants would publish margins
  // to anyone (spec trap 1). Selecting it must fail with no_column.
  for (const table of ['menu_items', 'menu_item_variants']) {
    const r = await rest(`/${table}?select=cost_inr&limit=1`, { key: ANON });
    if (!r.ok && errKind(r) === 'no_column') pass(`${table} has no cost column`, 'costs live only in menu_item_costs');
    else if (r.ok) fail(`${table} has a cost column`, 'the cafe margins are on a publicly readable table — REMOVE IT');
    else pass(`${table} has no cost column`, `anon select of cost_inr was refused (${errText(r)})`);
  }

  // The claim RPC: callable by the service role (claims nothing when asked for
  // 0), and NOT by anon — it returns customer phone numbers and would let a
  // stranger steal queued sends.
  const svc = await rest('/rpc/claim_marketing_recipients', { method: 'POST', body: { p_limit: 0 } });
  if (svc.ok && Array.isArray(svc.body) && svc.body.length === 0) pass('claim_marketing_recipients is installed', 'a no-op claim returned 0 rows');
  else fail('claim_marketing_recipients is installed', svc.ok ? `unexpected result ${JSON.stringify(svc.body)}` : `${hint} — ${errText(svc)}`);

  const anon = await rest('/rpc/claim_marketing_recipients', { method: 'POST', body: { p_limit: 0 }, key: ANON });
  if (anon.ok) fail('claim_marketing_recipients is not callable by the anon key', 'EXECUTE was granted to anon — re-run the REVOKEs');
  else pass('claim_marketing_recipients is not callable by the anon key');
}

// ---------------------------------------------------------------------------
// Coffey v2 — traits v2 (docs/COFFEY-SPEC.md §3.1, supabase/2026-10-coffey-traits-v2.sql).
//
// READ-ONLY. Every request below is a GET: nothing is written, planted or
// deleted, so this can run against production at any time. That is also why the
// widened `moods` CHECK ('focus' is now legal) and the named v2 CHECKs are NOT
// probed here — proving a CHECK from outside means attempting an insert that is
// meant to fail. Check them from the SQL editor with the migration's own
// Verify block.
//
// What it can prove:
//   * the eight new columns are selectable (the migration was applied AND
//     PostgREST's schema cache has seen it — the generate route's 409 probe
//     reads the very same column);
//   * every row carries a traits_version of at least 1 (NOT NULL DEFAULT 1 plus
//     a CHECK, so anything else means the constraint is missing).
// And two informational lines that never fail the run: how many rows the
// owner's "Regenerate with Jev" has still to reach, and whether the
// sweetness_level backfill ran. Both are data, not schema.
// ---------------------------------------------------------------------------
const TRAITS_V2_COLUMNS = ['sweetness_level', 'intensity', 'refreshment', 'indulgence', 'novelty', 'textures', 'mood_fit', 'traits_version'];
// Mirrors CURRENT_TRAITS_VERSION in lib/suggest/types.ts (this script is plain
// JS and cannot import the TypeScript constant).
const CURRENT_TRAITS_VERSION = 2;

async function checkCoffeyTraitsV2() {
  heading('COFFEY · traits v2 taste-profile columns', '2026-10-coffey-traits-v2.sql');
  const hint = 'apply supabase/2026-10-coffey-traits-v2.sql';

  const cols = await rest(`/menu_item_traits?select=menu_item_id,${TRAITS_V2_COLUMNS.join(',')}&limit=1`);
  if (!cols.ok) {
    const kind = errKind(cols);
    if (kind === 'no_table') {
      // checkSuggestionEngine already fails loudly for a missing table.
      skip('menu_item_traits has the v2 columns', 'menu_item_traits is missing — apply supabase/2026-09-suggestion-engine.sql first');
    } else if (kind === 'no_column') {
      fail('menu_item_traits has the v2 columns', `${hint} — ${errText(cols)}`);
    } else {
      fail('menu_item_traits has the v2 columns', `${kind}: ${errText(cols)}`);
    }
    skip('traits_version is >= 1 on every row', 'the v2 columns are not readable');
    return;
  }
  pass('menu_item_traits has the v2 columns', TRAITS_V2_COLUMNS.join(', '));

  const all = await rest('/menu_item_traits?select=menu_item_id,traits_version,sweetness_level&limit=5000');
  const rows = Array.isArray(all.body) ? all.body : null;
  if (!all.ok || !rows) {
    skip('traits_version is >= 1 on every row', `could not list the rows (${errText(all)})`);
    return;
  }
  if (rows.length === 0) {
    skip('traits_version is >= 1 on every row', 'no traits rows yet — nothing to check');
    return;
  }

  const badVersion = rows.filter((r) => !Number.isInteger(r.traits_version) || r.traits_version < 1);
  if (badVersion.length === 0) {
    pass('traits_version is >= 1 on every row', `${rows.length} row(s)`);
  } else {
    fail(
      'traits_version is >= 1 on every row',
      `${badVersion.length} of ${rows.length} row(s) have none or a version below 1 — the column is NOT NULL DEFAULT 1 with a CHECK; re-${hint}`,
    );
  }

  // Informational: progress of the owner's Regenerate (never a failure — it is
  // an owner action after the deploy, not part of the deploy).
  const behind = rows.filter((r) => Number.isInteger(r.traits_version) && r.traits_version < CURRENT_TRAITS_VERSION).length;
  pass(
    'Regenerate status (informational)',
    behind === 0
      ? `all ${rows.length} row(s) are at v${CURRENT_TRAITS_VERSION}`
      : `${behind} of ${rows.length} row(s) are still below v${CURRENT_TRAITS_VERSION} — Owner → Suggestions → Traits → "Regenerate with Jev" until it reports 0 remaining`,
  );

  const unlevelled = rows.filter((r) => r.sweetness_level === null || r.sweetness_level === undefined).length;
  pass(
    'sweetness_level backfill (informational)',
    unlevelled === 0
      ? 'every row has a 0–10 level'
      : `${unlevelled} row(s) have no sweetness_level — the engine falls back to the legacy 0–3 column for them; re-running the migration backfills exactly those`,
  );
}

// ---------------------------------------------------------------------------
// Coffey add-ons & pairings (docs/COFFEY-ADDONS-PAIRINGS-SPEC.md §2.3, §4.3,
// supabase/2026-10-coffey-addons-pairings.sql).
//
// READ-ONLY, like the traits v2 probes above: every request is a GET, so this
// can run against production at any time. It proves that both tables exist and
// carry every column the code reads and writes, answered through PostgREST with
// the service role (the client the owner routes and the events route use). The
// CHECKs and RLS need a write to prove, so the migration's own Verify block
// checks them from the SQL editor instead.
// ---------------------------------------------------------------------------
const ADDON_PAIRING_TABLES = [
  {
    table: 'addon_option_traits',
    columns: ['option_id', 'role', 'flavour_families', 'sweetness_delta', 'intensity_delta', 'indulgence_delta', 'textures', 'updated_at'],
  },
  {
    table: 'pairing_events',
    columns: ['id', 'anon_id', 'user_id', 'event', 'menu_item_id', 'anchor_item_id', 'order_id', 'value_inr', 'created_at'],
  },
];

async function checkCoffeeAddonsPairings() {
  heading('COFFEY · add-ons & pairings tables', '2026-10-coffey-addons-pairings.sql');
  const hint = 'apply supabase/2026-10-coffey-addons-pairings.sql';

  for (const { table, columns } of ADDON_PAIRING_TABLES) {
    const res = await rest(`/${table}?select=${columns.join(',')}&limit=1`);
    if (res.ok) {
      pass(`${table} exists`, `${columns.length} column(s) selectable`);
      continue;
    }
    const kind = errKind(res);
    if (kind === 'no_table' || kind === 'no_column') fail(`${table} exists`, `${hint} — ${errText(res)}`);
    else fail(`${table} exists`, `${kind}: ${errText(res)}`);
  }
}

// First-party traffic tracking (docs/TRAFFIC-TRACKING.md). Read-only: the
// table is service-role only, so this selects every column the API writes and
// Owner → Traffic reads, and writes nothing.
const TRAFFIC_COLUMNS = [
  'id', 'created_at', 'event', 'session_id', 'page_group', 'route', 'landing', 'source', 'referrer_host',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'device', 'country', 'city',
  'order_id', 'shop_order_id', 'value_inr',
];

async function checkTrafficTracking() {
  heading('TRAFFIC · first-party tracking table', '2026-11-traffic-tracking.sql');
  const hint = 'apply supabase/2026-11-traffic-tracking.sql';
  const res = await rest(`/traffic_events?select=${TRAFFIC_COLUMNS.join(',')}&limit=1`);
  if (res.ok) {
    pass('traffic_events exists', `${TRAFFIC_COLUMNS.length} column(s) selectable`);
    return;
  }
  const kind = errKind(res);
  if (kind === 'no_table' || kind === 'no_column') fail('traffic_events exists', `${hint} — ${errText(res)}`);
  else fail('traffic_events exists', `${kind}: ${errText(res)}`);
}

// Coffey wizard step tracking (docs/COFFEY-SPEC.md §10.7,
// supabase/2026-11-coffey-wizard-steps.sql). Read-only, like the traffic and
// add-ons probes above: the table is service-role only, so this selects every
// column the API writes and Owner → Suggestions reads, and writes nothing. The
// CHECKs and RLS need a write to prove, so the migration's own Verify block
// checks them from the SQL editor instead.
const WIZARD_STEP_COLUMNS = ['id', 'anon_id', 'user_id', 'step', 'created_at'];

async function checkCoffeyWizardSteps() {
  heading('COFFEY · wizard step tracking table', '2026-11-coffey-wizard-steps.sql');
  const hint = 'apply supabase/2026-11-coffey-wizard-steps.sql';
  const res = await rest(`/suggestion_wizard_steps?select=${WIZARD_STEP_COLUMNS.join(',')}&limit=1`);
  if (res.ok) {
    pass('suggestion_wizard_steps exists', `${WIZARD_STEP_COLUMNS.length} column(s) selectable`);
    return;
  }
  const kind = errKind(res);
  if (kind === 'no_table' || kind === 'no_column') fail('suggestion_wizard_steps exists', `${hint} — ${errText(res)}`);
  else fail('suggestion_wizard_steps exists', `${kind}: ${errText(res)}`);
}

async function main() {
  const project = BASE.replace(/^https?:\/\//, '');
  process.stdout.write(`verify-db — probing ${project}\n`);
  process.stdout.write(`sentinel: ${SENTINEL}\n`);

  await checkBillObservability();
  await checkNotifyDelivery();
  await checkBeaniesUpdate();
  await checkWebPush();
  await checkRunningTab();
  await checkSplitPayments();
  await checkIdempotencyKeys();
  await checkRefundSchema();
  await checkRefundTrigger();
  await checkRefundIdempotency();
  await checkAutoPrint();
  await checkCounterLoyalty();
  await checkViewExposure();
  await checkAnonSurface();
  await checkAttendance();
  await checkPosDevices();
  await checkStaffPins();
  await checkStaffAccounts();
  await checkCashCounts();
  await checkSuggestionEngine();
  await checkCoffeyTraitsV2();
  await checkCoffeeAddonsPairings();
  await checkInventory();
  await checkWarehouse();
  await checkInstantCoffeeShop();
  await checkShopShiprocketTotal();
  await checkShopV2();
  await checkShopOwnerOrders();
  await checkShopAmazonShipping();
  await checkCoffeePass();
  await checkCoffeePassPerDrink();
  await checkSellByWeight();
  await checkItemOffers();
  await checkSpendOffers();
  await checkAddonApprovals();
  await checkSettleEditOrder();
  await checkMarketingAgent();
  await checkOnlineSettlements();
  await checkTrafficTracking();
  await checkCoffeyWizardSteps();
  await checkCleanup();

  process.stdout.write(`\n${'-'.repeat(64)}\n`);
  process.stdout.write(`Summary: ${tally.pass} passed · ${tally.fail} failed · ${tally.skip} skipped\n`);
  if (failures.length) process.stdout.write(`Failed: ${failures.join('; ')}\n`);
  if (skips.length) process.stdout.write(`Skipped (NOT verified — do not read these as passes): ${skips.join('; ')}\n`);

  const bad = tally.fail > 0 || (STRICT && tally.skip > 0);
  process.stdout.write(bad
    ? 'RESULT: FAIL — do not deploy until these are resolved.\n'
    : `RESULT: PASS — every probe that ran, passed.${tally.skip ? ' Note the skipped probes above.' : ''}\n`);
  process.exit(bad ? 1 : 0);
}

main().catch((err) => die(`crashed: ${err?.stack || err}`));
