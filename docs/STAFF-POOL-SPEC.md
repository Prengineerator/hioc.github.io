# Staff Pool: a monthly amount the café sets aside for each staff member

Product owner spec, 2026-12-09. Builds on the payroll section of
`docs/PHASE-5-SPEC.md` and follows the shape of `docs/STAFF-ADVANCES-SPEC.md`,
which this feature sits next to on the Payroll page.

## The short answer

- The owner sets a **monthly pool amount** for each staff member (for example
  ₹500) on **/owner/payroll**, inside that person's row. It is the café's money,
  **on top of salary**. Pay does not go down.
- Each time that person's month is **finalized**, the amount is added to **their
  own pool balance**.
- A staff member can **ask to withdraw** from their balance on the staff app
  (**/staff/pool**). The owner **approves or declines** it on the Payroll page. An
  approved amount is **paid with that month's salary** as its own line.
- When someone leaves, the owner ticks **Full & final** when finalizing their last
  month. Their **whole remaining balance is paid out** in that payslip and the pool
  closes.

> Earned ₹18,000 + pool withdrawal ₹1,000 − advance ₹0 = **Net ₹19,000**

## Decisions (owner, 2026-12-09)

| Topic | Decision |
|---|---|
| Whose money goes in | The café adds it **on top of salary**. Nothing is held back from pay. |
| Pool per person or shared | **Per person.** Each staffer has their own balance. |
| Withdrawals | **Staff ask on the staff app, the owner approves**, and the amount is paid with that month's salary. |

Product owner defaults (say if any should change):

| Topic | Default |
|---|---|
| The monthly amount | A fixed ₹ per person, set by the owner, ₹0 to ₹10,000. ₹0 means not in the pool. A change applies from the next month not yet finalized. |
| When it is added | When that person's month is finalized. A tick on the Finalize step, on by default, lets the owner skip a month. |
| Starting balances | The owner can add a **one-off amount** with a note, for example a starting balance or a bonus put into the pool. |
| Who sees what | Staff see **only their own** balance, history and requests. Managers see nothing of others'. Only the **owner** sets amounts, approves and pays out. |
| Messages | None in this version. The owner sees waiting requests on the Payroll page. |

## What the owner sees

**At the top of the Payroll page**, when any request is waiting: *"2 pool
withdrawal requests waiting"*, with each one showing the person, amount, reason,
date asked and current balance, plus **Approve** and **Decline** (a short note is
optional).

**The payroll table** gets a **Pool** column showing that month's withdrawal or
F&F payout as `+₹1,000`. **Net** includes it. The cards at the top gain **Added
to pools this month** and **All pool balances** (what the café owes staff in
total).

**Opening a person's row** shows a **Pool** box:

1. **Monthly amount**: ₹500, with **Change**.
2. **Balance**: ₹3,000.
3. **History**: monthly additions, one-off additions, withdrawals and the F&F
   payout, with dates.
4. **Add one-off amount**: amount and note.

**The Finalize step** gains two ticks:
- *Add ₹500 to pool this month* (on by default).
- *Full & final: pay out the whole pool balance (₹3,500)* (off by default).

**The payslip email** gains:
- *Pool withdrawal +₹1,000* or *Pool payout (full & final) +₹3,500*.
- *Added to your pool this month: ₹500 · Pool balance now: ₹2,500*.

**CSV export** gains *Pool added*, *Pool paid* and *Pool balance*.

## What staff see (/staff/pool, "My pool")

- Their balance, and the history (additions and withdrawals).
- **Ask to withdraw**: amount (up to what is available) and a reason.
- Their requests: waiting, approved (paid with *month*), or declined with the
  owner's note. A waiting request can be withdrawn by them.
- One waiting request at a time.

Staff see nothing of anyone else's pool. Nothing changes on the POS or at the
counter.

## Worked examples (₹)

1. **Building up.** Monthly pool ₹500, salary ₹18,000, full attendance.
   - Each month net pay is **₹18,000** (pay is unchanged).
   - After six finalized months, the balance is **₹3,000**.
2. **A withdrawal.** In December they ask for ₹1,000 and the owner approves.
   - December: earned ₹18,000 + pool withdrawal ₹1,000 = **net ₹19,000**.
   - Balance: ₹3,000 − ₹1,000 + December's ₹500 = **₹2,500**.
3. **Withdrawal and advance in the same month.** Earned ₹18,000, pool withdrawal
   ₹1,000, advance ₹4,000.
   - **Net ₹15,000** (the advance comes off last, as today).
4. **Full & final.** They leave on 20 January.
   - Earned ₹12,000 for January.
   - The owner ticks both *add ₹500* and *Full & final*: the payout is ₹2,500 +
     ₹500 = **₹3,000**.
   - **Net ₹15,000.** The balance is now ₹0 and the pool is closed.
5. **Reversing a month.** The owner reverses December.
   - December's ₹500 addition and the ₹1,000 withdrawal both undo: the balance goes
     back to ₹3,000 and the approved request goes back to "approved, not yet paid".
   - Finalizing December again pays it again. Nothing is lost or paid twice.

## Rules that keep it safe

- **The balance is worked out, never typed.**
  - Balance = additions in finalized months + one-off additions − withdrawals and
    payouts paid in finalized months.
  - **Reversing** a month undoes everything in it (the same as advances).
- **No overdraft.** A request can be at most the balance minus requests already
  approved but not yet paid. The owner cannot approve more than that either.
- **Approved means paid with the next month that is finalized for that person.** If
  their current month is already finalized, it goes with the following month.
- **After F&F** the pool is closed: no more additions or requests. Reversing the
  F&F month reopens it.
- **Mistake guards.** Whole rupees only. Monthly amount ₹0 to ₹10,000; a one-off
  amount or a request ₹1 to ₹1,00,000. A one-off amount and a decline note are
  kept on record. A one-off amount can be removed until a finalized month counts
  it, the same lock as advances.
- **Owner-only money actions.** Setting amounts, one-off additions, approving and
  paying out check for the owner account on every request. The staff screen only
  ever reads or asks for the **signed-in staff member's own** pool. The server
  decides whose it is and never trusts an id sent from the phone. The new tables
  are closed to the browser (RLS on, no policies, REVOKE), like the payroll
  tables.
- **Frozen with the month.** Finalizing records the pool added, the pool paid, and
  which requests were paid, next to the rest of that person's frozen month.

## Out of scope

- Holding back part of salary, interest on the balance, or any rule that forfeits
  a balance (for example leaving without notice). F&F always pays the whole
  balance.
- The rest of a full & final settlement: notice pay, leave encashment, gratuity.
  This only pays out the pool; Deactivate on the Team page stays a separate step.
- WhatsApp or email alerts about requests and decisions.
- A shared team pot, and tips or service-charge sharing.

## Steps that are the owner's

1. **Database.** Run the new SQL file (to be added in `supabase/`) on **Hioc
   India** in the Supabase SQL editor **before** the new code goes live.
2. **Merge and release** the pull request once you are happy with it.
3. **Set each person's monthly amount** on the Payroll page, and add any starting
   balances as one-off amounts.
4. **Tell staff** about **My pool** on the staff app, and that the pool is the
   café's money on top of their salary.

## For the engineers

- **database-engineer** (first, because the screens depend on it):
  - `staff_pool_settings`: monthly amount per person, effective-dated (a change
    writes a new row, like `staff_employment`).
  - `staff_pool_entries`: one-off additions (who, amount, note, created/removed
    by and at, soft delete).
  - `staff_pool_requests`: user, amount, reason, status
    requested/approved/declined/withdrawn, decided by/at/note, `paid_run_id`.
    At most one `requested` per user (partial unique index).
  - `staff_pool_closures` (or equivalent), recording the F&F run.
  - `payroll_run_lines.pool_added_inr` and `pool_paid_inr`, integer, default 0.
  - RLS on, no policies, explicit REVOKE from anon and authenticated, numbered
    read-only verify queries, safe to run twice, and covered in
    `scripts/verify-db.mjs`.
- **web-engineer:**
  - Pure balance and pay maths in `lib/payroll/pool.ts`, with tests for the five
    examples above. Wire them into `computePayrollLine` (net = earned −
    deductions + pool paid − advance) and freeze them on finalize in
    `app/api/owner/payroll/route.ts`. Reversal must undo the request's paid state.
  - Owner-only routes (`getOwnerUser()`) for amounts, one-off additions, and
    approve/decline.
  - A staff route scoped to the signed-in person (pattern:
    `app/api/attendance/me`, `app/api/leave`).
  - The Pool box, column, stats, Finalize ticks and request banner in
    `components/owner/PayrollScreen.tsx`.
  - `/staff/pool` and a link in the staff menu.
  - Payslip lines in `lib/payroll/payslipEmail.ts`, and the CSV columns.
