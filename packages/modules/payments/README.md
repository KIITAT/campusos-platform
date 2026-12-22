# Online payments (`payments`)

Payments through the institution's own gateway account (P2-20). Off until an institution is given the module.
It depends on `finance` and `notices`, and softly on `academic`, `fees` and `parents`.

Cut b1 holds the foundation only: three tables, the adapter contract (`gateway.ts`) and the fake gateway
for tests (`testing/`). There is no route, page, job or real adapter yet.

- **Adapters.** One file that exports a `Gateway`. It reaches the network only through `Conn.call`: https to its own
  host for the mode, no redirects, 8 s for answer and body, 1 MB, and no part of a failed answer in an error or log
  beyond the status and the gateway's error code. Its test calls `gatewayContract` from `testing/contract.ts`.
- **Money.** Whole numbers in the currency's own smallest unit. `payments_captures` is the record of what was paid:
  amount, currency, payment id, connection and mode cannot be changed, and the module can delete no row.
- **Operator.** Before switching the module off for an institution, stop its connection and wait until no attempt is open.

Rollback of migration `0000` (only while there is no capture): the comment block at the head of `migrations/0000_payments.sql`.
