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
  (**/staff/pool**), **only for an emergency** and within limits:
  - at most **half their pool balance**, and **half a month's salary always
    stays in the pool**: it can never be withdrawn;
  - at most **once every 6 months**;
  - only after **6 months** of working at the café.
- The owner **approves or declines** it on the Payroll page. An approved amount is
  **paid with that month's salary** as its own line.
- When someone leaves, the owner ticks **Full & final** when finalizing their last
  month. Their **whole remaining balance is paid out** in that payslip and the pool
  closes.

> Earned ₹18,000 + pool withdrawal ₹2,000 − advance ₹0 = **Net ₹20,000**

## Decisions (owner, 2026-12-09)

| Topic | Decision |
|---|---|
| Whose money goes in | The café adds it **on top of salary**. Nothing is held back from pay. |
| Pool per person or shared | **Per person.** Each staffer has their own balance. |
| Withdrawals | **Staff ask on the staff app, the owner approves**, and the amount is paid with that month's salary. |
| When a withdrawal is allowed | **Emergencies only.** At most **50% of the balance**, and the balance must **never go below half a month's salary** (that part stays until F&F). **Once every 6 months**, and only after **6 months** of service. |

Product owner defaults (say if any should change):

| Topic | Default |
|---|---|
| The monthly amount | A fixed ₹ per person, set by the owner, ₹0 to ₹10,000. ₹0 means not in the pool. A change applies from the next month not yet finalized. |
| When it is added | When that person's month is finalized. A tick on the Finalize step, on by default, lets the owner skip a month. |
| Starting balances | The owner can add a **one-off amount** with a note, for example a starting balance or a bonus put into the pool. |
| Who sees what | Staff see **only their own** balance, history and requests. Managers see nothing of others'. Only the **owner** sets amounts, approves and pays out. |
| Messages | None in this version. The owner sees waiting requests on the Payroll page. |
| What counts as an emergency | Staff pick one of: **Medical or hospital**, **Death or serious illness in the family**, **Accident, fire or flood**, **Other emergency**, and must explain in a sentence or two. The owner decides whether it is a real emergency. |
| Can the owner go past the limits | **No.** The limits apply to the owner's approval too. For something bigger, the owner can give a salary advance as today. |

## What the owner sees

**At the top of the Payroll page**, when any request is waiting: *"2 pool
withdrawal requests waiting"*. Each one shows the person, the emergency type and
their explanation, the amount, the date asked, the current balance, and their
limit (for example *"limit ₹3,000: ₹9,000 must stay in the pool"*). Then **Approve** and
**Decline** (a short note is optional).

**The payroll table** gets a **Pool** column showing that month's withdrawal or
F&F payout as `+₹2,000`. **Net** includes it. The cards at the top gain **Added
to pools this month** and **All pool balances** (what the café owes staff in
total).

**Opening a person's row** shows a **Pool** box:

1. **Monthly amount**: ₹500, with **Change**.
2. **Balance**: ₹12,000, and what can be withdrawn now.
3. **History**: monthly additions, one-off additions, withdrawals and the F&F
   payout, with dates.
4. **Add one-off amount**: amount and note.

**The Finalize step** gains two ticks:
- *Add ₹500 to pool this month* (on by default).
- *Full & final: pay out the whole pool balance (₹11,000)* (off by default).

**The payslip email** gains:
- *Pool withdrawal +₹2,000* or *Pool payout (full & final) +₹11,000*.
- *Added to your pool this month: ₹500 · Pool balance now: ₹10,500*.

**CSV export** gains *Pool added*, *Pool paid* and *Pool balance*.

## What staff see (/staff/pool, "My pool")

- Their balance, and the history (additions and withdrawals).
- **Ask for an emergency withdrawal**: the emergency type, a short explanation,
  and an amount up to their limit. The screen shows the limit and how it was
  worked out.
- If they cannot ask yet, it says why and from when, for example *"You can ask
  from 14 March 2027 (6 months after your last withdrawal)"* or *"Available after
  6 months of work, from 2 May 2027"*.
- Their requests: waiting, approved (paid with *month*), or declined with the
  owner's note. A waiting request can be withdrawn by them.
- One waiting request at a time.

Staff see nothing of anyone else's pool. Nothing changes on the POS or at the
counter.

## Worked examples (₹)

1. **Building up.** Monthly pool ₹500, salary ₹18,000, full attendance.
   - Each month net pay is **₹18,000** (pay is unchanged).
   - After six finalized months the balance is **₹3,000**. That is below ₹9,000
     (half a month's salary), so **nothing can be withdrawn yet**.
   - After two years the balance is **₹12,000**.
2. **A withdrawal.** With ₹12,000 in the pool, they ask for ₹2,000 in December
   for a hospital bill, and the owner approves.
   - Their limit was **₹3,000**: ₹9,000 must stay in the pool.
   - December: earned ₹18,000 + pool withdrawal ₹2,000 = **net ₹20,000**.
   - Balance: ₹12,000 − ₹2,000 + December's ₹500 = **₹10,500**.
3. **Withdrawal and advance in the same month.** Earned ₹18,000, pool withdrawal
   ₹2,000, advance ₹4,000.
   - **Net ₹16,000** (the advance comes off last, as today).
4. **Full & final.** They leave on 20 January.
   - Earned ₹12,000 for January.
   - The owner ticks both *add ₹500* and *Full & final*: the payout is ₹10,500 +
     ₹500 = **₹11,000**. That includes the ₹9,000 that had to stay in the pool.
   - **Net ₹23,000.** The balance is now ₹0 and the pool is closed.
5. **The limits.** Salary ₹18,000.
   - Half a month's salary, **₹9,000, always stays** in the pool.
   - Balance ₹8,000: below ₹9,000, so **nothing can be withdrawn yet**.
   - Balance ₹12,000: half is ₹6,000, but only ₹3,000 is above the ₹9,000 that
     stays, so the limit is **₹3,000**.
   - Balance ₹30,000: half is ₹15,000, and ₹21,000 is above the ₹9,000, so the
     limit is **₹15,000**.
   - A withdrawal approved on 10 December: the next request can be made from
     **10 June**.
   - Joined on 1 September: the first request can be made from **1 March**.
6. **Reversing a month.** The owner reverses December.
   - December's ₹500 addition and the ₹2,000 withdrawal both undo: the balance goes
     back to ₹12,000 and the approved request goes back to "approved, not yet paid".
   - Finalizing December again pays it again. Nothing is lost or paid twice.

## Rules that keep it safe

- **The balance is worked out, never typed.**
  - Balance = additions in finalized months + one-off additions − withdrawals and
    payouts paid in finalized months.
  - **Reversing** a month undoes everything in it (the same as advances).
- **The withdrawal limits are checked by the server**, both when staff ask and
  again when the owner approves (the balance or salary may have changed in
  between):
  - **Amount:** limit = the lower of (a) half the *available* balance and (b)
    the available balance minus half the monthly salary in effect that day,
    never below ₹0, and rounded down to whole rupees. *Available* means the
    balance minus anything approved but not yet paid. Half a month's salary
    therefore always stays in the pool until F&F.
  - **Every 6 months:** at most one approved withdrawal in any 6 months, counted
    from the date the last one was approved. Declined or withdrawn requests do
    not count.
  - **6 months of service**, counted from the person's first employment date on
    the Payroll page. With no salary set up, they cannot ask.
  - **Emergency type and explanation** are required (10 to 300 characters).
- The F&F payout is not limited: it always pays the whole balance.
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

- The owner approving more than the limits, or more often (use an advance).
- Uploading proof such as a hospital bill.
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
   The owner Payroll page works as soon as it is released. The staff **My pool**
   screen stays hidden until you turn it on: in Vercel, set
   `NEXT_PUBLIC_FLAG_STAFF_POOL` to `true` for Production and redeploy.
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
    requested/approved/declined/withdrawn, emergency type (check-constrained
    list), explanation (10–300 chars), decided by/at/note, `paid_run_id`.
    At most one `requested` per user (partial unique index).
  - `staff_pool_closures` (or equivalent), recording the F&F run.
  - `payroll_run_lines.pool_added_inr` and `pool_paid_inr`, integer, default 0.
  - RLS on, no policies, explicit REVOKE from anon and authenticated, numbered
    read-only verify queries, safe to run twice, and covered in
    `scripts/verify-db.mjs`.
- **web-engineer:**
  - Pure balance, pay and **withdrawal-limit** maths in `lib/payroll/pool.ts`
    (amount cap, 6-month gap, 6-month service; returns the limit and, when
    refused, the reason and the date it opens), with tests for the six examples
    above. The ask route and the approve route both call it. Wire them into `computePayrollLine` (net = earned −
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
