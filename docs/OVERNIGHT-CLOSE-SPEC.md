# Paid orders left open overnight

Product owner spec, 2026-11-30. Extends the order lifecycle in
`docs/PHASE-1-SPEC.md` §F1 (`lib/orders/stateMachine.ts`).

## The short answer

A paid order that staff took on but never marked **Completed** is closed
automatically once its day is over. It is marked Completed by the system,
the customer earns their Beanies, stock is deducted, and **no message is sent
to the customer**.

Why: the staff Live orders board shows today's orders only. An order left open
at closing time drops off the board the next day, so nobody can see it to close
it and it stays "in progress" for good. The owner dashboard's In progress tile
counted those orders until 2026-11-30.

Nothing to switch on, no database file to run and no setting to change.

## Decisions (owner, 2026-11-30)

| Topic | Decision |
|---|---|
| Beanies on an order closed automatically | **Credited**, the same number a normal Complete gives. Example: a ₹431 bill earns 43 Beanies, worth ₹43 off a later bill. |
| Which orders | **All paid orders**, counter and website alike. |

## The rules

| # | Rule |
|---|---|
| OC-1 | **Which orders.** A menu order (not a HIOC Ritual pass sale) that is **paid**, has **nothing still owed** on it (`balance_due_inr` not above 0), and is **Accepted, Preparing or Ready**. |
| OC-2 | **Old enough.** Placed before the start of the current IST day **and** at least 4 hours ago. An order taken late in the evening is never closed while the café may still be making it; it is picked up by the morning run instead. |
| OC-3 | **When.** On every run of the existing check at `/api/cron/expire-orders`: 12:00, 16:00, 20:00 and 00:00 IST, plus the 08:30 IST backstop. So every order that qualifies is closed by 08:30, before the café opens. |
| OC-4 | **One state machine.** The move to Completed is a `system` transition in `lib/orders/stateMachine.ts`, with a guard that needs the order to be paid with nothing owed. Staff, the owner and customers gain no new move: nobody can skip steps by hand. |
| OC-5 | **What a close does.** Marks the order Completed (version-guarded, so it never overwrites a change staff made at the same moment); writes the status event as `system` with the reason `Closed automatically: paid order left open overnight`; credits Beanies; deducts stock; tells any open order-status page. |
| OC-6 | **What a close does not do.** No WhatsApp or email of any kind: no "ready" message, no bill, no feedback request, no Beanies update. These would arrive hours late, some of them at midnight. |
| OC-7 | **Safe to repeat.** A second run finds nothing to do. Beanies and stock are each taken once per order, as they already are for a normal Complete. |
| OC-8 | **Never in the way.** A failure on one order is logged and the run moves to the next. This step runs **last**, after the abandoned-payment expiry and the shop steps that share the run, so it can neither stop them nor use up their time. Each run closes at most **25 orders** and starts no new one after **8 seconds**; anything left waits for the next run. |

## What is left alone, and why

- **Unpaid orders.** Money is still owed, so a person has to deal with them.
  They stay on the Settle screen, which already lists unpaid bills from any
  day. Once settled, a later run closes them.
- **Orders nobody accepted (status New).** A website order that was paid but
  never accepted may never have been made. Closing it would hide a customer
  who paid and got nothing. It stays open for a person to serve or refund.
- **Paid bills with a balance still to collect.** Same reason as unpaid orders.
- **Partly refunded orders.** Staff cannot complete these with a plain tap
  either; the automatic close follows the same rule.

## What staff see

No change on any screen. Staff should keep tapping Complete during service:
that is what sends the customer their bill and their Beanies update. This only
catches what is missed.

## What the owner sees

- The In progress tile and Live operations no longer carry orders from past
  days.
- In an order's history, a close made this way reads as done by the system,
  with the reason in OC-5, so it can be told apart from a staff tap.

## Out of scope

- A morning note to the owner saying how many orders were closed this way.
- Showing yesterday's open orders on the staff board.
- Any change to who may cancel or refund an order.

## The owner's steps

None.
