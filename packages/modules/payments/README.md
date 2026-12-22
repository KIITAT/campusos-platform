# Online payments (`payments`)

Payments through the institution's own gateway account (P2-20). Off until an institution is given the module.
It depends on `finance` and `notices`, and softly on `academic`, `fees` and `parents`.

Cut b1 holds the foundation only: three tables, the adapter contract (`gateway.ts`) and the fake gateway
for tests (`testing/`). There is no route, page, job or real adapter yet.

- **Adapters.** One file that exports a `Gateway`. It reaches the network only through `Conn.call`: https to its own
  host for the mode, no redirects, 8 s for answer and body, 1 MB, and no part of a failed answer in an error or log
  beyond the status and the gateway's error code. Its test calls `gatewayContract` from `testing/contract.ts`.
- **Returned payments.** Ask only through `askStatus` and `askPayment`, never the adapter directly. They check every
  payment; a refused one comes back named (`refused`, or `GatewayError.fault`) and must be shown to a person.
- **Same payment twice.** One gateway payment id is stored once per institution, gateway and mode. A conflict whose
  row belongs to another connection, or differs in amount or currency, is not "already recorded": a person looks.
- **Money.** Whole numbers in the currency's own smallest unit. `payments_captures` is the record of what was paid:
  amount, currency, payment id, connection, gateway and mode cannot be changed, a set receipt id stays (a gateway
  receipt is never voided; a refund is recorded on its own), and the module can delete no row.
- **Operator.** Before switching the module off for an institution, stop its connection and wait until no attempt is open.

Rollback of migration `0000` (only while there is no capture): the comment block at the head of `migrations/0000_payments.sql`.
