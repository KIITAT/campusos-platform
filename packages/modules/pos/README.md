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
- **Offline billing (0.9.0).** See "Offline billing" below. Off per outlet by default.
- **Books.** Each bill posts once to finance as one sales invoice (with the POS number and a snapshot guard) and one receipt per tender, inline and then by the `pos.post-pending` job. A failure is an exception in the queue (`/m/pos/postings`), never a half posting. Credit notes post as a finance return; a refund posts as a payment on the receivable side, submitted by the approving manager.
- **Loyalty.** Off by default. Separate loyalty and marketing consents; the balance is the sum of an append-only ledger; redemption is a discount before tax; a credit note reverses earned points in proportion.
- **Privacy.** `dpdp_subject.erase_pos`, `dpdp_retention.purge_pos`, guest erase and export, and a 30-day receipt-address clear.

Rollback of migration `0000` (only on a database with no POS bills): the comment block at the head of `migrations/0000_restaurant_pos.sql`.

The internal `__testHooks.afterInvoice` hook in `api/posting.ts` lets tests pause or fail a posting between the invoice and its receipts.

## Offline billing

Only the Windows desktop client bills without a connection. It is off until an administrator ticks **Allow offline billing on desktops** for the outlet. Ask your accountant first: a lost computer leaves a gap of 500 invoice numbers, and that needs their yes.

**How it works.** While it is online, the desktop takes a **lease** on the register whose session the cashier has open, renews it every five minutes and keeps a copy of the menu and taxes. Offline bills take their own series (`PSAE-2627-000001`), numbered by the desktop. When the connection returns they are uploaded in number order, stored exactly as printed, posted and taken out of stock. A printed bill is never refused: a conflict is a flag on **Offline billing** (`/m/pos/offline`).

**The lease rules.** One computer holds a register at a time. The register cannot be counted or closed while the lease is live: choosing Count on the desktop ends it, once every bill has arrived. Offline billing stops after 12 hours without a connection, or at 500 bills waiting. The bill prefix and the series character cannot change once a lease exists.

**Flags.** `menu_changed`, `item_inactive`, `discount_over_limit`, `clock_skew`, `chain_broken` (the file on the computer was edited or damaged), `duplicate_reference` and `reference_masked` are for you to look at. `late` arrived after a release; `after_count` is not in that day's cash count; `stock_counted` means the store was counted after the sale, so count those items again. `tax_differs` means the server would now charge something else, because invoice rounding or the GST scheme changed during the outage. Its posting waits in the queue: put the finance setting back **with every register closed**, press **Retry**, then set it again; otherwise the accountant posts the bill by hand.

**A lost or reinstalled computer.** A manager who did not hold the lease (an administrator may release their own) chooses **Release a lost desktop** and says the last bill number they know was printed. The next 500 numbers of the emergency series are set aside, so none is ever used twice. Bills the computer did print are accepted if it comes back. The unused numbers are not reported as gaps: the number series report data (`GET /reports/series`) lists them under `lost`.

**If an outlet setting is cleared during an outage** (GSTIN, state or FSSAI number), the bills wait on the computer until it is filled in again.

**What the desktop does not see.** Guests' QR orders still reach the server, but nobody at an offline till sees them and they expire after 30 minutes: turn QR ordering off, or accept orders from a phone that is online. Offline tickets never reach the kitchen screen; the kitchen works from paper. A stock count taken while a till has not reported for ten minutes says so: count again after it has synced.

**A bill of a closed month** waits in the posting queue as `period_closed`. An administrator uses **Retry on date**, and tells the accountant, because its tax falls in a month already filed. An offline sale of a stock item whose posting is refused because the item has moved since (`finance_stock_in_order`) needs **Retry on date** by an administrator too.

Not here (deferred, see plan P2-24 section 9): ESC/POS on the server, aggregators, cash on delivery, a points liability posting.
