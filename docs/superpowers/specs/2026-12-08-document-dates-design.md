# Dates you choose on every record (2026-12-08)

**Why:** the user asked for a date picker on job cards, estimates, invoices "and all the services including the expenses and
purchase". Until now those records took their date from the clock when saved or issued, so a garage could not enter
yesterday's paperwork, a car that came in before the system, or a supplier delivery entered a day late.
The user said "go ahead and build" (builder's calls below, marked *call*).

## What already had a date (unchanged)
Expenses, supplier bills (bill date, due date), goods received (supplier's invoice date), supplier payments, bank money,
journals, payroll, fixed assets.

## What gets one
| Record | Date(s) | Rules |
|---|---|---|
| Job card | **Date in** (default today), **Promised by** (optional) | any valid date; promised not before date in |
| Estimate | **Estimate date** (default today), **Valid until** (optional) | valid until not before the estimate date |
| Invoice | **Invoice date**, chosen on the draft; blank = the day it's issued | at issue: not in the future, not in a locked month / filed VAT period (`checkNotLocked`); a warning (not a refusal) when the date is out of order with the invoices numbered around it |
| Credit note | **Date** in the credit-note dialog (default today) | not before the invoice's date, not in the future, not locked |
| Customer payment (both payment windows) | **Received on** (default today) | not in the future, not locked (already checked by the server) |
| Purchase order | **Order date** (default today), **Expected** (optional) | expected not before the order date |
| Goods received | **Received on** (default today), beside the supplier's invoice date | not in the future |
| Return to supplier / cores back | **Date** (default today) | not in the future, not locked |
| Core write-off | **Date** (default today) | not in the future, not locked |
| Warranty claim | **Claim date** (default today) | not in the future |

## How (builder's calls)
- **Migration 33** adds `documents.doc_date / promised_date / valid_until`, `purchase_orders.order_date / expected_date`,
  `goods_receipts.received_date`, `core_writeoffs.writeoff_date`, `warranty_claims.claim_date` (all `YYYY-MM-DD`).
  Existing rows get their Dubai day from `issued_at`/`created_at`; draft invoices stay blank (= the issue day). The sync
  triggers of the backfilled tables are dropped first, as in migrations 30 and 32, so every database backfills its own
  rows unlogged (the app re-creates the triggers with the new columns on start).
- *call:* an issued invoice / credit note keeps using `issued_at` for the books, VAT, ageing and due date. A past date is
  stored as `issued_at = <date>T08:00:00Z` (noon in Dubai); today keeps the real time. `doc_date` always equals its Dubai day.
- *call:* stock that leaves the shelf when a back-dated invoice is issued is still dated the day it moved (only the
  invoice and its cost of parts carry the invoice date).
- *call:* core write-offs post on `writeoff_date`; goods receipts still post on the supplier's invoice date, falling back
  to `received_date`.
- Printouts show the chosen dates (Date in / Promised by on the job card, Valid until on the estimate, order and expected
  dates on the PO); document and PO lists show the chosen date.
- Cloud before PCs (migration 33).

## Not doing
Future-dated invoices; changing the date of an issued invoice (use a credit note); time-of-day pickers.
