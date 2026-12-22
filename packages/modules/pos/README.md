# Restaurant POS (`pos`)

An optional module for a restaurant till (P2-24). It depends on `finance`.

- **People.** No new core role. An administrator appoints a STAFF user as `cashier` or `manager` at an outlet (`pos_staff`). An administrator counts as a manager; a manager counts as a cashier; the accounts office may read reports and the posting queue and retry postings.
- **Several outlets (P2-24c).** Up to 20 active outlets, each with its own registers, staff, floors, stations, menu, bill prefix and walk-in party; guests and points are tenant-wide. A call on a record uses the record's outlet; a list or create call takes `outletId`, else the outlet of the open session, else the only one the person may act at (`choose_outlet` otherwise). `POST /menu/copy` starts a second outlet's menu.
- **Registers.** Up to eight registers per outlet. Each register has its own bill and credit-note series (`PSA-2627-000001`, `PSAC-2627-000001`), its own session and drawer, and closes its own day. A credit uses the bill's series even when another till issues it. `GET /rollup` gives the outlet day.
- **Orders.** Dine-in, takeaway and manual delivery. Every order write takes the row lock and the caller's `expectedVersion`; a stale version is `stale_order`. Lines freeze name, price, tax template, HSN or SAC and menu revision when added.
- **Billing.** `checkout/begin` locks the order; `bill/issue` writes bill, lines, taxes and tenders in one transaction under a per-register counter row, so a number is never skipped. Issued documents are immutable (triggers).
- **Prices and customers (P2-24c).** An outlet may price GST-inclusive (needs invoice rounding and whole-rupee prices); discounts per line and as a fixed amount, one approval rule for both; a B2B bill names a finance customer by GSTIN and still charges CGST and SGST. Bills issued from 0.4.0 are hash version 2.
- **Recipes and stock (P2-24c, 0.7.0).** A menu item, variant or modifier may use stock items (g/Kg and ml/Ltr convert; every other unit is the item's own). What a bill used is frozen at issue and posted to the outlet's store after the bill; a shortage waits in the posting queue and never stops a sale. A credit note asks whether the food goes back. Wastage, stock counts, low stock, and stock, food-cost and wastage reports. An item sold from stock takes no recipe.
- **Table QR ordering (P2-24c, 0.6.0).** Off per outlet by default. A manager makes a table's QR token (shown once, stored as a hash). A guest's order waits in a staging table until a cashier accepts it onto the table; nothing is accepted if the menu or a price changed. Unanswered orders expire after 30 minutes. Payment is at the counter. The host calls `tablePublic` (`menuFor`, `place`, `status`) on its public routes and applies the `pos.table.*` rate buckets.
- **Kitchen (P2-24c).** A `kitchen` appointment sees only the kitchen feed (`GET /kds`), marks tickets ready, recalls them within ten minutes and marks items unavailable.
- **Books.** Each bill posts once to finance as one sales invoice (with the POS number and a snapshot guard) and one receipt per tender, inline and then by the `pos.post-pending` job. A failure is an exception in the queue (`/m/pos/postings`), never a half posting. Credit notes post as a finance return; a refund posts as a payment on the receivable side, submitted by the approving manager.
- **Loyalty.** Off by default. Separate loyalty and marketing consents; the balance is the sum of an append-only ledger; redemption is a discount before tax; a credit note reverses earned points in proportion.
- **Privacy.** `dpdp_subject.erase_pos`, `dpdp_retention.purge_pos`, guest erase and export, and a 30-day receipt-address clear.

Rollback of migration `0000` (only on a database with no POS bills): the comment block at the head of `migrations/0000_restaurant_pos.sql`.

The internal `__testHooks.afterInvoice` hook in `api/posting.ts` lets tests pause or fail a posting between the invoice and its receipts.

Not here (deferred, see plan P2-24 section 9): offline authority, ESC/POS, recipes, aggregators, cash on delivery, a points liability posting.
