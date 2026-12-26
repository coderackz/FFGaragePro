# Cancel a paid invoice: refund, credit or re-issue — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cancelling an issued invoice settles its money in the same action (refund now, keep as credit, or move to a corrected draft copy), with part-by-part restock, credit-note refunds, walk-in customers, a refund voucher and a tidier journal.

**Architecture:** Server first (packages/server, packages/shared), then the desktop screens (apps/desktop). The cancel route keeps its shape — numbers reserved before the transaction, everything inside one `db.tx` — and grows a `money` choice. Refunds stay negative receipts (no new posting rule); moving money is allocations; a customer change on a corrected draft is a new insert-only `credit_transfers` record with its own posting rule.

**Tech Stack:** TypeScript, Fastify, `node:sqlite`, zod (packages/shared), React + Tailwind (apps/desktop), Vitest (packages/server/test), Playwright (apps/desktop/test).

**Spec:** docs/superpowers/specs/2026-12-26-cancel-refund-reissue-design.md

## Global Constraints

- Money in integer fils; VAT 5%; nothing is ever deleted from the books — reverse, never rewrite posted entries.
- One migration, **id 38**. Cloud before PCs. Every new route/permission goes in the central access table (packages/server/src/access.ts).
- Permissions: cancel issued invoice = `credit_notes.issue`; refund (anywhere) also `payments.record`; cancel & re-issue also `invoices.edit`.
- No new icons on document screens. Copy is plain English, sentence case, AED amounts via `formatAED`.
- Walk-in auto-tick names (case-insensitive, trimmed): `Cash`, `Cash customer`, `Walk-in`, `Walk in`.
- Refund date: never in the future, never before the invoice's date; refund amount ≤ min(paid on the invoice, customer's available credit).
- Already-posted journal narrations and line positions are not rewritten; tidy-up applies to display order and new postings.
- Run long verifications under `caffeinate -ims`. `npm run build --workspaces --if-present` before any e2e.

## Review Focus

1. **Direct invoice (no job card) re-issued** — the corrected invoice must not take its stocked parts off the shelf a second time. Test in Task 5.
2. **Partly credited invoice cancelled with refund** — cap is what's paid and still the customer's credit after the automatic credit note; never refunds money a prior credit note already released and refunded. Test in Task 4.
3. **Held credit and the account card** — while a corrected draft is open, Use credit / Refund credit on the customer's account card can't touch the held amount. Test in Task 2.
4. **Corrected draft deleted or cancelled** — held money becomes ordinary credit; the job card stays Invoiced (not back to Completed). Test in Task 5.
5. **Same invoice cancelled offline on two PCs, both refunding or re-issuing** — the cloud keeps both credit notes (today's rule); today's `cancel_dropped` message must also name the second place's refund or corrected draft, so nobody pays out twice unseen. Test in Task 9.

---

### Task 1: Migration 38 and shared schemas

**Files:**
- Modify: `packages/server/src/migrations.ts` (append migration 38)
- Modify: `packages/shared/src/schemas.ts` (cancelSchema, creditNoteSchema, issueSchema, receiptSchema, customer schema)
- Modify: `packages/sync/src/tables.ts`, `packages/sync/src/apply.ts` (labels map at ~650)
- Test: `packages/server/test/refund-migration.test.ts`

**Interfaces:**
- Produces (DB): `customers.walk_in INTEGER NOT NULL DEFAULT 0`; `documents.reissue_of TEXT` (the cancelled invoice a corrected draft corrects); `documents.held_fils INTEGER NOT NULL DEFAULT 0` (credit held for that draft); `receipts.reason TEXT`, `receipts.document_id TEXT` (the invoice or credit note a refund is for); `document_lines.no_return INTEGER NOT NULL DEFAULT 0` (credit-note line whose part stayed on the car); table `credit_transfers (id TEXT PK, from_customer_id, to_customer_id, amount_fils INTEGER > 0, document_id TEXT, created_by, created_at)`; `journal_entries.source_type` gains `'credit_transfer'` (rebuild as migration 37 did); `sync_issues.kind` gains `'held_credit_short'` (rebuild as migration 37 did).
- Produces (shared):
  - `refundSchema = z.object({ amountFils: positive int, method: z.enum(PAYMENT_METHODS), date: day })`
  - `cancelSchema` adds `money: z.enum(["refund","credit","reissue"]).optional()`, `refund: refundSchema.optional()`, `noReturnLineIds: z.array(z.string().max(100)).max(500).default([])`
  - `creditNoteSchema` adds `noReturnLineIds` (same shape)
  - `issueSchema` adds `difference: z.enum(["refund","credit"]).optional()`, `refund: refundSchema.optional()`
  - `receiptSchema` adds `reason: optionalText(500)`, `documentId: z.string().uuid().optional()`
  - customer create/update schema adds `walkIn: z.boolean().optional()`
- `credit_transfers` registered in sync tables as `insertOnly`.
- The customers route stores `walkIn` as `walk_in` and returns `walkIn: boolean` on every customer output (add to the test: create with `walkIn: true`, GET returns it).

- [ ] **Step 1: Write the failing test** — `refund-migration.test.ts`: build a schema-37 database (follow `cancel-migration.test.ts`'s pattern), insert customers named `"Cash"`, `" walk-in "`, `"CASH CUSTOMER"`, `"Walk in"`, `"Cashew Trading"`, run migrations; assert `walk_in` is 1 for the first four and 0 for `Cashew Trading`; assert inserting a `journal_entries` row with `source_type = 'credit_transfer'` and a `sync_issues` row with `kind = 'held_credit_short'` succeeds; assert existing journal entries and sync issues survive with identical rows.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/refund-migration.test.ts` — Expected: FAIL (no migration 38).
- [ ] **Step 3: Implement migration 38** with the columns, table and the two CHECK rebuilds above (same foreign-keys-off rebuild shape as migration 37; drop and let the app restore sync triggers as migration 34 notes). Add the shared schema fields.
- [ ] **Step 4: Run** the test and `npx vitest run packages/server/test/cancel-migration.test.ts packages/server/test/books-edit-migration.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(refund): migration 38 — walk-in customers, refund links, held credit, credit transfers`

### Task 2: Refunds reusable inside a transaction; held credit

**Files:**
- Modify: `packages/server/src/routes/receipts.ts`
- Modify: `packages/server/src/ledger.ts`
- Modify: `packages/server/src/books/rules.ts` (`postReceipts` narration)
- Test: `packages/server/test/refunds.test.ts`

**Interfaces:**
- Produces: `heldCreditFils(db: Db, customerId: string): number` in ledger.ts — sum of `held_fils` on the customer's draft invoices with `reissue_of IS NOT NULL AND cancelled_at IS NULL`.
- Produces: `availableCreditFils(db: Db, customerId: string): number` = `customerBalance(...).creditFils − heldCreditFils(...)`, never below 0.
- Produces: `recordReceipt(db: Db, numbers: NumberSource | undefined, input: ReceiptInput, user: SessionUser, reserved: Reserved | null): string` in receipts.ts — the body of today's POST /api/receipts transaction (plan allocations, take the number, insert, allocate, audit), callable inside another `db.tx`; stores `reason` and `document_id`. The route becomes reserve → `db.tx(() => recordReceipt(...))`.
- Refund cap and Use credit (POST /api/receipts/:id/allocations) check `availableCreditFils` instead of `creditFils`.
- `postReceipts` narration for a refund: `Refund ${number} to ${customer}` plus ` (${linked number})` when `document_id` is set, e.g. `Refund RCT-00006 to Cash (INV-00012 cancelled)` when the linked invoice is cancelled, `(CN-00004)` for a credit note.

- [ ] **Step 1: Write the failing tests** in `refunds.test.ts`:
  - `refund records reason and linked document` — refund −1575 with `reason: "Changed mind"`, `documentId: <credit note id>`; GET receipt returns both.
  - `held credit can't be refunded or used` — set a draft invoice's `held_fils = 1000, reissue_of = <id>` directly in the db for a customer with credit 1500; refund of 600 → 400 `"The refund is more than the customer's credit of AED 5.00"`; refund of 500 → 200; Use credit allocation of 600 → 400.
  - `refund narration names the linked document` — post pending; the receipt's journal entry narration equals `Refund RCT-0000N to Gulf Fleet LLC (CN-00001)`.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/refunds.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the three functions and the route changes.
- [ ] **Step 4: Run** `npx vitest run packages/server/test/refunds.test.ts packages/server/test/receipts.test.ts packages/server/test/payments-edit.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(refund): reusable refunds with reason and link; held credit excluded`

### Task 3: Credit notes — parts left on the car, and refunding a credit note

**Files:**
- Modify: `packages/server/src/routes/documents.ts` (`issueCreditNote`, `full()` output)
- Test: `packages/server/test/credit-note-refund.test.ts`

**Interfaces:**
- `issueCreditNote(inv, input, user, reserved)` honours `input.noReturnLineIds` (invoice line ids): those lines post no stock return and store `no_return = 1` on the credit-note line; `returnToStock: false` still means none return. A line id that isn't on the invoice → 400 `That line isn't on ${inv.number}`.
- Document `full()` for an issued credit note adds `refundableFils: number` = min(credit note gross − refunds already linked to it, `availableCreditFils(customer)`), and `refunds: { id, number, amountFils, method }[]` (receipts with `document_id` = it).
- Refund on a credit note = POST /api/receipts with negative amount and `documentId` = credit note; server refuses more than `refundableFils` with `Only ${formatAED(x)} of ${cn.number} can be refunded`.

- [ ] **Step 1: Write the failing tests:**
  - `a part left on the car stays sold` — invoice with stocked filter ×2 (on hand 8); credit note with `noReturnLineIds: [filterLine]` → on hand stays 8; credit-note line has `no_return` true in output; books: no `stock` entry for it.
  - `other parts still go back` — two part lines, one in `noReturnLineIds` → only the other returns.
  - `refund on a credit note` — paid invoice 10500, credit note for 5250 → `refundableFils` 5250; refund −5250 with `documentId` → 200; then `refundableFils` 0; another −100 → 400.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/credit-note-refund.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `credit-notes.test.ts invoice-credit.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(refund): credit notes keep fitted parts; refund a credit note`

### Task 4: Cancel window money — refund now or keep as credit

**Files:**
- Modify: `packages/server/src/cancel.ts` (`cancelCheck`, `cancelDocument`)
- Modify: `packages/server/src/routes/documents.ts` (cancel route)
- Test: `packages/server/test/cancel-refund.test.ts`

**Interfaces:**
- `CancelCheck.creditNote` grows to `{ creditFils, paidFils, leavesCreditFils, refundableFils, lastMethod: PaymentMethod | null, walkIn: boolean, invoiceDate: string }` where `refundableFils` = min(paid on the invoice, customer's available credit once the credit note is in) and `lastMethod` = method of the newest receipt allocated to it.
- `CancelCheck.invoiceParts: { lineId, description, qty }[]` — the invoice's garage-supplied part lines that would go back on the shelf (same rule as `issueCreditNote`'s returns).
- `cancelDocument(db, docId, input, user, issueCredit?, refund?)` — `refund?: () => string | null` records the refund receipt (route reserves the receipt number before the tx) after the credit note.
- Cancel route rules, in this order, before any number is reserved:
  - issued invoice with `paid_fils > 0` and no `money` → 400 `Choose what happens to the ${formatAED(paid)} paid`
  - `money: "credit"` for a walk-in customer → 400 `A walk-in customer can't be left with credit: refund it or move it to a corrected invoice`
  - `money: "refund"` without `payments.record` → 403
  - refund amount > `refundableFils` → 400 `You can refund up to ${formatAED(x)}`; date in the future or before the invoice date → 400 (reuse the receipt date messages)
  - the credit note gets `noReturnLineIds` from the input and `reason` = remark; the refund receipt gets `amountFils = −amount`, `reason` = remark, `documentId` = the invoice
- Money not refunded stays as ordinary credit (no extra record).

- [ ] **Step 1: Write the failing tests** (extend the `world()` pattern from `cancel-invoice.test.ts`):
  - `refund it now in another method` — invoice 15750 paid by card; cancel `{ money:"refund", refund:{ amountFils:15750, method:"cash", date:today } }` → customer balance 0, credit 0; books: credit-note entry + receipt entry `Dr 1100 / Cr 1000 15750`; cash on hand net −15750 vs card clearing +15750.
  - `part refund leaves the rest as credit` — refund 10000 of 15750 → customer credit 5750.
  - `refund cap after an earlier credit note` — invoice 20000 paid 20000; manual credit note 5000 then refund 5000 from the account card; cancel with refund 20000 → 400 `You can refund up to AED 150.00`; with 15000 → 200, balance 0.
  - `paid invoice needs a money choice` → 400 message above; `walk-in can't keep credit` → 400 message above.
  - `cashier without payments.record can't refund` → 403; with `money:"credit"` → 200.
  - `unticked parts stay sold` — `noReturnLineIds: [filter line]` → on hand unchanged.
  - `cancel-check shows refundable, last method, walk-in and parts`.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/cancel-refund.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `cancel.test.ts cancel-invoice.test.ts numbers-not-wasted.test.ts` — Expected: PASS (an unpaid invoice cancels with no `money`, as today).
- [ ] **Step 5: Commit** `feat(refund): cancel a paid invoice with a refund or as credit, one action`

### Task 5: Cancel and re-issue — corrected draft copy with held money

**Files:**
- Modify: `packages/server/src/cancel.ts`, `packages/server/src/routes/documents.ts` (cancel, issue, delete/cancel of drafts, `full()`)
- Modify: `packages/server/src/stock.ts` (`chainIds`)
- Test: `packages/server/test/cancel-reissue.test.ts`

**Interfaces:**
- `money: "reissue"` (needs `invoices.edit`; route reserves an invoice number for the draft and a credit-note number before the tx). Inside the tx: credit note with **every** part line in `noReturnLineIds`; then a draft invoice via `insertDoc` copying customer, vehicle, odometer, notes, `source_id` (the job card, when the old invoice had one), `prices_include_vat`, LPO, discount fields and lines (`writeLines` with the old lines); `reissue_of` = old invoice id; `held_fils` = the money released by the credit note (old invoice's paid amount). Response adds `correctedId`.
- `chainIds(db, doc)`: when `doc.reissue_of` is set, the chain also includes the corrected invoice's chain (recursively: old invoice and its job card), so `takenByPart` sees parts already taken. Ids are de-duplicated (the draft and the old invoice share the job card).
- `stockDifference(db: Db, docId: string): { partId: string; name: string; qty: number }[]` in stock.ts — what `reconcileDocumentStock` would post, without posting: `qty > 0` comes off the shelf, `qty < 0` goes back; empty when nothing moves. `reconcileDocumentStock` uses it, so the preview and the issue can't disagree. Differences are posted on the corrected invoice (reason `invoice`), so the books show `<part> sold on INV-new` / `<part> returned on INV-new` (Dr Inventory / Cr cost of parts sold for a return) and no second cost-of-parts entry for unchanged parts.
- `full()` of a draft with `reissue_of` adds `stockChanges` = `stockDifference(...)`.
- Issue route, for a draft with `held_fils > 0`: after the issue, allocate `min(held_fils, gross, availableCredit + held_fils)` from the customer's receipts with leftover (oldest first, via the receipts allocation helper) to it, then `held_fils = 0`. If held > gross: requires `difference`; `"refund"` needs `payments.record` and `refund` (amount ≤ held − gross) and records it via `recordReceipt` with `documentId` = new invoice, reason `Difference on re-issue of ${old number}`; `"credit"` leaves it. Missing `difference` → 400 `${formatAED(held − gross)} is left over from ${old number}: refund it or keep it as credit`.
- Draft deleted or cancelled with `reissue_of` set: `held_fils = 0`, and the job-card revert in `cancelDocument` (`status = 'completed'`) is skipped.
- `full()` adds `reissueOf: { id, number } | null`, `reissuedAs: { id, number } | null`, `heldFils`.

- [ ] **Step 1: Write the failing tests:**
  - `re-issue from a job card` — job card with stocked filter ×2 converted, invoiced, paid 10500; cancel `money:"reissue"` → old invoice cancelled, credit note issued, on hand unchanged (8), draft has same lines, `reissueOf` = old, `heldFils` 10500, job card status still `converted`; customer `availableCredit` 0.
  - `issuing the corrected invoice moves the money` — change its date to yesterday, issue → status `paid`, held 0, customer balance 0.
  - `smaller corrected invoice: refund the difference` — reduce a line so gross 8400; issue without `difference` → 400 with `AED 21.00 is left over from INV-…`; with `difference:"refund", refund:{amountFils:2100, method:"cash", date:today}` → paid, balance 0; refund receipt linked.
  - `larger corrected invoice` — gross 12600 → part paid, owes 2100.
  - **Review focus 1:** `direct invoice re-issued takes no stock twice` — invoice (no job card) with filter ×2 (on hand 8); re-issue and issue the copy → on hand 8, `stockChanges` empty; removing one filter on the draft before issuing → on hand 9.
  - `only the difference moves` (job card and direct invoice, each) — filter ×2 (on hand 8), brake pads ×1 (on hand 5): draft raises filter to 3 and drops the pads → `stockChanges` = `[{filter, 1}, {pads, -1}]`; issue → filter 7, pads 6. Swap filter for oil (on hand 4) → filter back to 10, oil 3. Unchanged lines → on hand unchanged and no new `stock` or `cogs` journal entries for them.
  - `returned on the corrected invoice` — after the pads go back, the books have `Brake pads returned on INV-…` (the new number) with Dr 1200 Inventory / Cr 5000 cost of parts sold at the cost they left at.
  - `an added part short on the shelf` — draft adds filter ×20 with 8 on hand → issue refused as any invoice is today (same message), nothing moves, money still held.
  - **Review focus 4:** `deleting the corrected draft frees the money` — delete the draft → `availableCredit` 10500; job card still `converted`. Same for cancelling the draft.
  - `re-issue needs invoices.edit` → 403 for a role without it.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/cancel-reissue.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `cancel*.test.ts stock*.test.ts documents.test.ts document-dates.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(refund): cancel and re-issue as a corrected draft holding the money`

### Task 6: Credit moved to another customer on a corrected draft

**Files:**
- Create: `packages/server/src/credit-transfers.ts`
- Modify: `packages/server/src/routes/documents.ts` (issue), `packages/server/src/ledger.ts` (`accountAsOf`, `customerLedger`), `packages/server/src/books/rules.ts` (new `postCreditTransfers`), `packages/server/src/books/post.ts` (call it)
- Test: `packages/server/test/credit-transfers.test.ts`

**Interfaces:**
- `transferCredit(db: Db, from: string, to: string, amountFils: number, documentId: string, userId: string): string` inserts a `credit_transfers` row and audits `credit.transfer` with both customer names.
- Issue route: a corrected draft whose `customer_id` differs from its `reissue_of` invoice's customer transfers the held amount to the new customer *before* allocating (Task 5). The issue response carries `warning: "AED x of credit moved from <old> to <new>"`.
- `accountAsOf`: `received` includes `+ transfers in − transfers out` (as of the transfer day); statements show rows `Credit from <old>` / `Credit moved to <new>`.
- `postCreditTransfers`: `Dr 1100 Receivables (from) / Cr 1100 Receivables (to)`, narration `Credit moved from ${from} to ${to} (${number})`, `source_type 'credit_transfer'`, post key `credit_transfer:<id>`.

- [ ] **Step 1: Write the failing tests:** re-issue a paid 10500 invoice for customer A, change the draft's customer to B, issue → A balance 0 and credit 0; B's invoice paid; statements show both rows; journal has the transfer entry with both customer ids; activity log has `credit.transfer`.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/credit-transfers.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `ledger.test.ts books-posting.test.ts books-reports.test.ts` — Expected: PASS (trial balance still balances).
- [ ] **Step 5: Commit** `feat(refund): move held credit when a corrected invoice changes customer`

### Task 7: Journal tidy-up

**Files:**
- Modify: `packages/server/src/books/journals.ts` (`entryOut` and any export of entry lines)
- Modify: `packages/server/src/books/rules.ts` (`postSalesDocuments` narrations)
- Test: `packages/server/test/journal-tidy.test.ts`

**Interfaces:**
- Entry lines come out debits first, then credits, each group in stored `position` order (`ORDER BY (l.debit_fils = 0), l.position`); the same order in journal CSV/PDF exports and the general-ledger drill-down.
- New narrations: credit note → `Credit note ${cn} for ${invoice}`; corrected invoice → `Invoice ${number} (re-issue of ${old})`; plain invoice unchanged.

- [ ] **Step 1: Write the failing tests:** issue + credit an invoice, post → the credit-note entry's lines from GET /api/books/journal/:id are `[Dr 4000, Dr 2100, Cr 1100]` and narration `Credit note CN-00001 for INV-00001`; an entry posted before the change (insert one directly with the old narration) keeps its narration.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/journal-tidy.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `books-*.test.ts manual-journals.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(books): debits first; credit notes and re-issues name their invoice`

### Task 8: Desktop screens and the refund voucher

**Files:**
- Modify: `apps/desktop/src/renderer/components/document/CancelDialog.tsx`
- Modify: `apps/desktop/src/renderer/pages/DocumentPage.tsx` (issue step difference prompt; credit note Refund button and refunds list; links "Re-issued as" / "Corrects"; held-credit note on the draft)
- Modify: `apps/desktop/src/renderer/components/ReceivePaymentDialog.tsx`, `AccountCard.tsx` (reason field on refunds; print voucher after a refund)
- Modify: customer form (walk-in tick) — the component that edits customers
- Modify: `apps/desktop/src/renderer/print/templates.ts`, `print.ts` (`renderRefundVoucherHtml`, `printRefundVoucher`)
- Modify: `apps/desktop/src/renderer/lib/types.ts`
- Create: `apps/desktop/test/refund.spec.ts`, `playwright.refund.config.ts`; add `"e2e:refund"` to root package.json

**Interfaces:**
- CancelDialog for an issued invoice with `paidFils > 0`: radio `What happens to the ${amount} paid?` with **Refund it now** (Amount, Method default `lastMethod`, Date default today with `min` = invoice date, `max` = today), **Keep as credit for ${customer}** (hidden when `walkIn`), **Move to a corrected invoice**; line under refund when amount < paid: `${formatAED(rest)} stays as credit for ${customer}`. Refund disabled with `You can't record payments` when the user lacks `payments.record`. Parts section `Parts on this invoice — Back on the shelf` with ticks (all ticked), hidden for reissue. Unpaid issued invoice: buttons **Cancel invoice** and **Cancel and re-issue**. After reissue, navigate to `correctedId`. After a refund, toast with **Print voucher**.
- Issue of a corrected draft with `stockChanges` non-empty: before anything else, a window `Issuing ${number} will` listing `Take off the shelf: ${name} ×${qty}` and `Put back on the shelf: ${name} ×${-qty}` rows, with **Issue** / **Go back**; empty `stockChanges` → no window. The leftover window (below) follows it when both apply.
- Issue of a corrected draft with leftover: a small window `${formatAED(x)} is left over from ${old}` with **Refund it** (method, date) / **Keep as credit** (hidden for walk-in).
- Credit note screen: **Refund** button when `refundableFils > 0`, opening `ReceivePaymentDialog` in refund mode with `documentId` and amount capped at `refundableFils`; list of refunds under it.
- `renderRefundVoucherHtml(r: Receipt, garage, settings): string` — title `Refund voucher`, voucher number, date, customer, amount in figures and words (reuse the receipt template's amount-in-words), method, reason, linked document number, `Received by` signature line; A4/thermal as receipts.

- [ ] **Step 1: Write the failing e2e** `refund.spec.ts`: (a) issue + pay an invoice by card, cancel with refund in cash → invoice shows Cancelled — credited by CN-…; customer balance AED 0.00; voucher print opens; (b) cancel and re-issue → lands on the draft with "Corrects INV-…", issue it → Paid with no stock window; a second re-issue that removes a part → the window says `Put back on the shelf: <part> ×1`, Go back leaves it a draft, Issue puts it back; (c) credit note Refund button refunds and disappears; (d) walk-in customer: Keep as credit not offered.
- [ ] **Step 2: Run** `npm run build --workspaces --if-present && npm run e2e:refund` — Expected: FAIL.
- [ ] **Step 3: Implement** the screens and print template.
- [ ] **Step 4: Run** `npm run e2e:refund && npm run e2e:cancel && npm run e2e:credit` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(refund): cancel window money choices, re-issue, credit note refunds, refund voucher`

### Task 9: Sync — held credit spent elsewhere, double cancels

**Files:**
- Modify: `packages/sync/src/apply.ts`
- Test: `packages/server/test/sync-refund.test.ts` (follow the existing cloud-sync test setup, 90 s timeouts)

**Interfaces:**
- At the cloud, after applying a change set that includes a corrected invoice's allocations: if the customer's allocations from credit exceed their real credit (credit used elsewhere while offline), trim the newest allocation to fit (as `allocation_trimmed` does for bills) and raise `held_credit_short`: `${invoice} couldn't take ${formatAED(x)} of held credit: it was used on another PC. ${invoice} still owes ${formatAED(x)}.`
- An issued invoice cancelled on two PCs (existing `cancel_dropped` branch, apply.ts ~322): the message gains what the dropped place also did — `… has been credited twice — check their balance.` becomes `… has been credited twice${refund ? ` and ${refundNo} refunded ${formatAED(x)}` : ""}${draft ? `; corrected draft ${draftNo} was also made` : ""} — check their balance and the drawer.` (refund = the receipt with `document_id` = the invoice created at that cancel's moment; draft = the invoice with `reissue_of` = it made at that moment). Both refunds and both drafts stay.

- [ ] **Step 1: Write the failing tests:** (a) PC1 re-issues (draft holds 10500) offline; PC2 uses 10500 of that customer's credit on another invoice and syncs first; PC1 issues the corrected invoice and syncs → cloud invoice owes 10500, issue raised. (b) **Review focus 5:** both PCs cancel the same paid 10500 invoice with a full cash refund offline → after both sync: two credit notes, two refunds, customer balance 0, cash on hand −21000 against +10500 received, one `cancel_dropped` issue whose message contains `refunded AED 105.00` and `check their balance and the drawer`. (c) the same with both choosing re-issue → message contains `corrected draft INV-`.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/sync-refund.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus the existing cloud-sync tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(sync): held credit spent elsewhere and double refunds raise a sync issue`

### Task 10: Full verification

- [ ] **Step 1:** `caffeinate -ims npm test` — Expected: all unit tests pass.
- [ ] **Step 2:** `npm run build --workspaces --if-present` then every `e2e:*` script — Expected: all green.
- [ ] **Step 3:** Commit any test-only fixes; note the release line for garages: *update the cloud first; update every PC before cancelling paid invoices with the new window; walk-in tick was set for customers named Cash / Walk-in.*
