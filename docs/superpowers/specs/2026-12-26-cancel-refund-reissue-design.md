# Cancelling a paid invoice: refund, credit or re-issue; credit-note refunds; clearer journal

Agreed with the user 2026-12-26. Builds on the cancel & archive design (docs/superpowers/specs/2026-12-09-cancel-and-archive-design.md).

## Why
The user cancelled two paid test invoices on the live demo garage arabian-star (INV-00012 remark "reefund",
INV-00013 remark "date changing") and found the journal confusing. Cancelling an issued invoice issues a full credit
note, which reverses the sale and VAT correctly, but the payment stays recorded as received: cash on hand still holds
AED 30.22 and the walk-in "Cash" customer is left with a credit of AED 30.22. The refund the user meant never reached
the books, and the date fix needed a new invoice with the money moved onto it by hand. A refund exists today (Refund
credit on the customer's account card), but nothing leads to it from a cancel or a credit note.

## Goals
1. Cancelling an issued invoice that has money paid on it asks what happens to that money: **Refund it now**, **Keep
   as credit**, or **Move to a corrected invoice** — in the cancel window, done in one action.
2. **Cancel and re-issue**: the cancel makes a corrected draft copy; the payment moves to it when it is issued.
3. **Refund on the credit note screen** for manual credit notes that leave the customer owed money.
4. **Walk-in customers** are never left holding credit after a cancel.
5. **Refund voucher** printed for the customer to sign.
6. **Return-to-stock choice** in the cancel window, part by part, instead of always restocking.
7. **Journal tidy-up**: debits listed before credits in every entry; narrations name the linked document.

## Non-goals
- No editing of an issued invoice in place (rejected: hides a credit note and a number change; bad for VAT/audit).
- No un-cancel. No change to how a credit note posts sales/VAT (that is already right).
- No refunds through a card terminal or bank integration; a refund is recorded, the money is moved by the garage.

## Anti-goals (a failure even if it works)
- A cancel that half-happens: credit note issued but the refund or the restock choice lost.
- Cash, card or bank balances in the books that don't match the drawer after a refund.
- Money silently disappearing: whatever is not refunded or moved must show as the customer's credit.
- Changing how already-posted entries read in a way that alters amounts, accounts or entry numbers.

## Approaches considered (user picked)
- **Where the choices live — all in the cancel window (picked)** vs. cancel as today plus a "next step" banner
  on the cancelled invoice. The banner is less work but keeps cancel two steps, and skipping it leaves the same
  half-done books.
- **Re-issue — corrected draft copy (picked)** vs. "edit issued invoice" that credits and re-numbers behind the
  scenes (Zoho-like). The draft copy keeps the credit note and new number visible and builds on what exists.

## The user's decisions
- Refund, credit and re-issue choices all in the cancel window, one action.
- A refund can use a different method from the payment (paid by card, refunded in cash is fine).
- Re-issue = a corrected draft copy; payment moves to it.
- All seven goals in this round, journal tidy-up included.

## How it works

### The cancel window, issued invoice with money paid
```
Cancel INV-00012                        Paid: AED 15.75
Remark: [ customer changed mind      ]

What happens to the AED 15.75 paid?
 (•) Refund it now     Amount [15.75]  Method [Cash ▾]  Date [26-12-2026]
 ( ) Keep as credit for <customer>
 ( ) Move to a corrected invoice (cancel & re-issue)

Parts on this invoice                    Back on the shelf
 Oil filter ×1                                 [✓]
 Brake pads ×1                                 [✓]
```
- "Paid" = the money allocated to this invoice now (`paid_fils`) — not the customer's other credit.
- **Refund it now**: amount defaults to all that's paid, editable down to 0.01, never above the smaller of what's
  paid on the invoice and the customer's credit once the credit note is in (so nothing is refunded twice);
  one method per cancel (a split refund: refund part here, the rest from the account card); method
  is any payment method (cash, card, bank transfer, cheque), defaulting to the method of the latest payment on the
  invoice; date defaults to today, never in the future, never before the invoice date. Whatever isn't refunded
  stays as credit and the window says so ("AED 5.00 stays as credit for Ahmed").
- **Keep as credit**: today's behaviour, said plainly.
- **Move to a corrected invoice**: see Cancel and re-issue.
- Unpaid issued invoice: no money question; the window still offers **Cancel** or **Cancel and re-issue**.
- Draft invoices: unchanged (no money, no credit note).
- Everything — credit note, refund receipt, restock, cancel fields, the corrected draft — happens in one database
  transaction; if any part fails nothing is saved. Offline it travels and syncs as one change set, like today's cancel.

### Return to stock, part by part
- Shown for **Refund it now** and **Keep as credit** only. **Move to a corrected invoice** means the work was done:
  no parts go back, the ticks are hidden, and the corrected invoice carries the parts without taking stock again
  (the stock chain must see them as already taken).
- Lists the invoice's part lines the garage supplied that come off the shelf (same rule as the credit note screen's
  return-to-stock today), all ticked. Unticked parts stay sold (fitted on the car: their cost stays in cost of parts).
- The automatic credit note carries the choice per line. Manual credit notes keep their current all-or-nothing tick
  (builder may move it to per line if it's cheap; not required).

### Cancel and re-issue
- Cancel credits the old invoice in full (as today) and creates a **draft copy**: same customer, vehicle, job card
  link (`source_id`), lines, prices, discounts, LPO and notes; date today; new number when issued. The user lands on
  the draft to fix the date, customer, lines or prices, then issues it as normal.
- The job card stays "converted" and points at the newest invoice; the vehicle history shows all three
  (old invoice Cancelled — credited by CN-…, re-issued as INV-…).
- **Money**: all the money paid on the old invoice becomes the customer's credit **held** for that draft: available
  credit, auto-allocation, Use credit and every Refund exclude it until the draft is issued, cancelled or deleted. When the draft is
  issued the set-aside money is put against it automatically. If the new invoice is smaller than the money, the issue
  step asks: refund the difference (same refund fields) or keep it as credit. If the customer was changed on the
  draft, the set-aside credit moves to the new customer at issue (recorded in the activity log) — the issue step says
  so first.
- If the draft is later cancelled or deleted, the held money becomes the original customer's ordinary credit, and
  the job card stays invoiced (a new invoice is made by duplicating). The job card points at the draft from creation.
- At issue, refunding a difference needs `payments.record`; without it the difference stays as credit.
- Stock: nothing returns to the shelf on a re-issue (above). When the corrected invoice is issued, only the
  difference from the cancelled invoice moves: parts added (or a quantity raised) come off the shelf, parts removed
  (or a quantity lowered) go back on it; a part swapped for another does both. Unchanged parts don't move.
  Before issuing, the issue step asks first when anything will move:
  `Issuing INV-00014 will take off the shelf: Oil filter ×1 · put back on the shelf: Brake pads ×2` —
  **Issue** / **Go back**. Nothing moves, nothing is asked. Parts bought for the job (not shelf stock) that are
  removed don't go on the shelf; their cost stays on the job, as today.
- Links: old invoice ↔ credit note ↔ corrected invoice, shown on each ("Re-issued as INV-00014",
  "Corrects INV-00013").

### Refund on the credit note screen
- An issued credit note whose customer has credit shows **Refund** (up to the smaller of the credit note's amount and
  the customer's credit). Same dialog and posting as the account card's Refund credit.

### Walk-in customers
- New tick on the customer: **Walk-in (counter) customer**. The cancel window hides "Keep as credit" for them;
  "Refund it now" is the default. A credit note screen for a walk-in shows Refund prominently.
- The tick is on the customer form. The migration ticks it for existing customers named exactly "Cash", "Cash
  customer", "Walk-in" or "Walk in" (case-insensitive, trimmed); garages can untick. Release note says so.

### Refund voucher
- Every refund (from the cancel window, the credit note screen or the account card) can print a **Refund voucher**:
  garage header, voucher number (the refund receipt's number), date, customer, amount in figures and words, method,
  reason (the cancel remark or credit note reason), linked invoice/credit note, "Received by" signature line.
  Uses the existing receipt print layout and settings (A4/thermal as receipts do).

### Journal tidy-up
- Every journal entry lists debit lines before credit lines, on screen, in prints and exports (sort when shown; stored
  positions of posted entries are not rewritten).
- Narrations name the link: "Credit note CN-00003 for INV-00012", "Refund RCT-00006 to Cash (INV-00012 cancelled)",
  "Invoice INV-00014 (re-issue of INV-00013)". New entries only; already-posted narrations stay as they are.
- The journal entry view links to its source document (invoice, credit note, receipt) where it doesn't already.

## Books (no new accounts)
- Credit note: unchanged — Dr sales by kind, Dr output VAT / Cr receivables.
- Refund: unchanged posting of a negative receipt — Dr receivables / Cr the method's account (cash on hand, card
  receipts clearing, bank, cheques).
- Restock: only ticked parts post Dr inventory / Cr cost of parts sold.
- Moving money to the corrected invoice is an allocation only (no journal entry).

## Permissions
- Cancelling an issued invoice still needs `credit_notes.issue`. Choosing **Refund it now** also needs
  `payments.record`; without it the option is shown disabled with the reason.
- Cancel and re-issue also needs the right to create invoices (`invoices.edit`).
- Refund on a credit note needs `payments.record`.

## Data
- One migration (38): customer walk-in flag; whatever links the corrected draft to the cancelled invoice and holds
  the set-aside credit; per-line restock choice on credit-note lines if not already stored. Cloud before PCs, as
  always; old PCs must update before using the new cancel window (a release note).

## Offline / sync
- Refund receipts use the offline receipt number series as receipts do today.
- Cancel vs. a change elsewhere that finished the invoice: the existing rule (finishing change wins, cancel dropped,
  sync issue) also drops its refund and corrected draft.
- Held credit used elsewhere before the draft is issued (e.g. allocated to another invoice on another PC): the
  draft issues with whatever is still available; the rest stays owed; a sync issue tells the Owner.

## Calls made while writing this up (for the user to check)
- Re-issue returns no parts to the shelf; the corrected invoice doesn't take them again.
- Money for a corrected draft is held for it, not ordinary credit.
- Refund cap = smaller of paid-on-invoice and the customer's credit; one method per cancel.
- Re-issue moves all money paid; the difference is settled at issue.
- Cancelled/deleted corrected draft: job card stays invoiced; money becomes ordinary credit.
- Walk-in tick auto-set for customers named Cash / Cash customer / Walk-in / Walk in.

## Left to the builder
Exact placement and wording on screens (no new icons on document screens), the migration's shape, how set-aside
credit is stored, test coverage (unit + an e2e for each path: refund, credit, re-issue, credit-note refund, walk-in,
restock ticks, voucher print).
