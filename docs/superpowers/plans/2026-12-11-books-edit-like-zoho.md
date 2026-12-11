# Books: Edit Like Zoho — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bills, expenses, supplier payments and manual journals can be created, edited, voided/deleted, cloned and given attachments, Zoho-style, while the books correct themselves by reverse-and-repost.

**Architecture:** Each item is one synced, editable row whose lines live in `lines_json` (the `journal_drafts` precedent), so a line set merges as one field. The catch-up posting step (`books/pending.ts`) compares each item's content fingerprint with the fingerprint stored on its live journal entry; a difference posts an edit reversal (flagged `edit_reversal = 1`) plus a fresh entry; a delete/void posts the reversal alone. Reports hide same-date edit-reversal pairs unless "Show edit history" is ticked. The cloud referees offline clashes in `packages/sync/src/apply.ts`.

**Tech Stack:** TypeScript, Fastify, `node:sqlite`, zod (`@ffgp/shared`), React + Tailwind (apps/desktop renderer), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-11-books-edit-like-zoho-design.md` (read it first, especially "How the books follow" and "Decisions after the builder check").

## Global Constraints

- Money in integer fils; every journal entry balances; posted `journal_entries`/`journal_lines` rows are never updated or deleted.
- Migration **37**; cloud is deployed before PCs. Existing bills/expenses/payments/journals become revision 0 and post nothing new.
- Locked period: no create/edit/void/delete of an item dated on or before `settings.books.lockDate`, and no edit moving its date there. Message: `The books are locked up to <d MMM yyyy>` (reuse `checkNotLocked`).
- Customer invoices, credit notes, receipts and goods receipts are not changed.
- Screens stay English. Every create/edit/void/delete writes the activity log (`audit()`), with before/after.
- New right `books.delete` ("Delete & void in Books"); the Owner always has it; migration grants it to built-in roles `accountant` and `admin`.
- Run long verifications under `caffeinate -ims`. `npm run build --workspaces --if-present` before `e2e:electron`.

## Review Focus

1. **Edit, then sync, then edit again before the posting place catches up** — expect exactly one live entry per item afterwards, matching the final content (Task 3 test `several edits post once`).
2. **An item edited after the lock date moved past its original entry** — expect the reversal and new entry at lock+1, not hidden (Task 3 test `late edit pair is visible`).
3. **Removing a payment's allocation, then entering a new bill** — expect the payment *not* re-applied automatically (Task 6 test `kept advance is not auto-applied`).
4. **Deleting an expense created from a bank line** — refused while the bank line is matched; after unmatch, delete works and the bank line becomes unmatched-and-free (Task 5 test `bank-line expense delete`).
5. **Bulk delete of a mix of deletable and paid bills** — deletable ones go, the paid ones are reported by number with the reason, nothing half-done per bill (Task 4 test `bulk delete reports each`).

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/server/src/migrations.ts` | migration 37 (schema, data moves, role grant) |
| `packages/shared/src/payables.ts`, `books.ts`, `roles.ts`, `settings.ts` | schemas, `books.delete` right, `manual_journal` numbering |
| `packages/server/src/books/revisable.ts` (new) | fingerprint, live entry lookup, `postRevisable()` |
| `packages/server/src/books/history.ts` (new) | SQL filter hiding edit-history pairs |
| `packages/server/src/books/rules.ts` | bills/expenses/payments/manual journals posting via `postRevisable` |
| `packages/server/src/books/manual.ts` (new) | manual journal create/update/publish/delete/clone/reverse |
| `packages/server/src/payables/bills.ts`, `money.ts`, `payments.ts`, `ledger.ts` | edit/void/delete/clone; drafts excluded |
| `packages/server/src/attachments.ts` (new) + `routes/attachments.ts` (new) | attachments on any item |
| `packages/server/src/routes/payables.ts`, `books.ts` | new routes |
| `packages/sync/src/tables.ts`, `apply.ts` | editable tables, cloud referee, new issue kinds |
| `apps/desktop/src/renderer/components/ItemList.tsx` (new) | Zoho list shell: tabs, search, ticks, bulk bar, detail pane |
| `apps/desktop/src/renderer/components/ItemHistory.tsx`, `Attachments.tsx` (new) | History tab, attachment strip |
| `apps/desktop/src/renderer/pages/payables/BillsPage.tsx`, `BillEditor.tsx` (new), `ExpensesPage.tsx`, `ExpenseEditor.tsx` (new), `PaymentsMadePage.tsx` (new) | screens |
| `apps/desktop/src/renderer/pages/books/JournalsPage.tsx`, `JournalEditor.tsx`, `ReportPage.tsx` | manual journals; "Show edit history" |
| `apps/desktop/test/books-edit.spec.ts` (new), `playwright.booksedit.config.ts` (new) | e2e |

---

### Task 1: Migration 37 and shared schemas

**Files:**
- Modify: `packages/server/src/migrations.ts` (append `{ id: 37, foreignKeysOff: ["supplier_bills", "supplier_bill_lines"], sql, run }`)
- Modify: `packages/shared/src/payables.ts`, `packages/shared/src/books.ts`, `packages/shared/src/roles.ts`, `packages/shared/src/settings.ts`
- Modify: `packages/sync/src/tables.ts`
- Test: `packages/server/test/books-edit-migration.test.ts`

**Interfaces — Produces:**
- `supplier_bills`: rebuilt with `status IN ('draft','posted','cancelled')` (UI: posted = Open, cancelled = Void); new columns `lines_json TEXT NOT NULL`, `revision INTEGER NOT NULL DEFAULT 0`, `deleted_at TEXT`, `deleted_by TEXT`, `updated_by TEXT`. `supplier_bill_lines` stays as a **local derived copy** of `lines_json` (removed from `SYNC_TABLES`).
- `expenses`: `lines_json TEXT NOT NULL` (backfilled to one line from account_id/description/net/vat/vat_fils), `revision`, `deleted_at`, `deleted_by`, `updated_by`, `updated_at`. Top-level `account_id`/`description` = first line's (kept for old lists).
- `supplier_payments`: `revision`, `deleted_at`, `deleted_by`, `updated_by`, `updated_at`, `keep_advance INTEGER NOT NULL DEFAULT 0`.
- `supplier_allocations`: no columns; becomes editable (hard delete syncs as `delete`).
- `manual_journals` (new): `id, series, seq, number, date, narration, lines_json, status CHECK IN ('draft','published'), revision, reverses_journal_id, deleted_at, deleted_by, created_by, created_at, updated_by, updated_at`.
- `journal_entries`: `ALTER TABLE ADD COLUMN edit_reversal INTEGER NOT NULL DEFAULT 0`, `ADD COLUMN fingerprint TEXT`.
- `attachments` (new): `id, owner_type CHECK IN ('supplier_bill','expense','supplier_payment','manual_journal'), owner_id, file_name, mime, data_base64, created_by, created_at`; `expenses.photo` rows copied in (`file_name` `receipt.jpg`, mime from the data URL).
- Data move: each `journal_drafts` row of kind `manual` → `manual_journals` draft (number `''`); each `journal_entries` row with `source_type='manual'` and not reversed → `manual_journals` published row with the same id as the entry's `source_id` (else new), `number` = entry `number`; its existing `post_key` `manual:<draftId>` is the revision-0 entry for that journal (set `source_id` mapping in `run()`).
- Role grant in `run(db)`: for `roles` with `built_in IN ('accountant','admin')`, add `"books.delete"` to `permissions.rights`.
- Drop sync triggers of the altered tables first (pattern of migration 36).
- Shared: `billSaveSchema = supplierBillSchema.extend({ status: z.enum(["draft","posted"]).default("posted") })`; `expenseLineSchema = billLineSchema`; `expenseSchema` gains `lines: z.array(expenseLineSchema).min(1).max(50)` (old single-line fields accepted and turned into one line); `supplierPaymentEditSchema = supplierPaymentSchema.omit({ allocations: true, supplierId: true })`; `manualJournalSchema = journalDraftSchema.extend({ status: z.enum(["draft","published"]) })`; `Right` gains `"books.delete"` with `needs: ["payables","books"]` (RIGHTS `needs` becomes `AreaKey | AreaKey[]`, "any of"); `NumberingKey` gains `"manualJournal"` with source `manual_journal`, default prefix `MJ` (old journals keep their JV numbers).
- `SYNC_TABLES`: `expenses`, `supplier_payments`, `supplier_allocations` lose `insertOnly`; add `manual_journals` and `attachments` (after `accounts`/`users`, before `journal_entries`); remove `supplier_bill_lines`.

- [ ] **Step 1: Write failing tests** in `books-edit-migration.test.ts`: a database migrated to 36 (use `migrate(db, 36)` as `cancel-migration.test.ts` does) with one bill (2 lines), one cancelled bill, one expense with a photo, one payment, one manual draft and one posted manual journal; then `migrate(db)` and assert:
  - `bill.lines_json` parses to the 2 lines; `revision = 0`; cancelled bill `status = 'cancelled'`.
  - expense `lines_json` has 1 line equal to its old fields; one `attachments` row with `owner_type='expense'`.
  - `manual_journals` has the draft (status `draft`) and the posted one (status `published`, `number` = the entry's JV number).
  - built-in `accountant` role's rights contain `books.delete`; a custom role's don't.
  - `postPending` after migration posts **0** entries (`SELECT COUNT(*) FROM journal_entries` unchanged).
- [ ] **Step 2:** `npx vitest run packages/server/test/books-edit-migration.test.ts` → FAIL.
- [ ] **Step 3:** Implement migration 37 and the shared changes above.
- [ ] **Step 4:** Test passes; `npm run typecheck` passes.
- [ ] **Step 5:** Commit `feat(books-edit): migration 37 — editable bills, expenses, payments, manual journals, attachments`.

### Task 2: Revisable posting core

**Files:**
- Create: `packages/server/src/books/revisable.ts`, `packages/server/src/books/history.ts`
- Test: `packages/server/test/books-revisable.test.ts`

**Interfaces — Produces:**
- `fingerprint(entry: { date: string; lines: PostLine[] }): string` — sha256 of JSON of `[date, lines sorted by (accountId, supplierId, customerId)]` with debit/credit/vatBox; narration excluded.
- `liveEntry(db: Db, sourceType: SourceType, sourceId: string): { id: string; date: string; fingerprint: string | null; lines: PostLine[] } | null` — newest entry with that source not reversed by any entry (`NOT EXISTS reverses_id = e.id`). A revision-0 legacy entry has `fingerprint` null: compute it from its lines.
- `postRevisable(c: PostCtx, item: { sourceType: SourceType; sourceId: string; keyBase: string; narration: string; wanted: { date: string; lines: PostLine[] } | null }): number` — `wanted = null` means deleted/void. Behaviour:
  - no live entry and `wanted` → post `keyBase:<k>` (k = count of entries with `post_key LIKE keyBase || ':%'` + legacy key, so keys never repeat) with `fingerprint`.
  - live entry, same fingerprint → nothing.
  - live entry, different (or `wanted` null) → post reversal (`sourceType: "reversal"`, `reversesId`, `edit_reversal = 1`, dated the live entry's date, key `keyBase:<k>:rev`), then the new entry if `wanted`.
  - Returns entries posted. `PostInput` gains `editReversal?: boolean` and `fingerprint?: string`, written by `postEntry`.
- `history.ts`: `hideEditHistory(alias = "e"): string` — SQL condition true for entries that are **not** (an `edit_reversal = 1` entry whose reversed entry has the same `date`) and **not** (an entry reversed by such a same-date edit reversal).

- [ ] **Step 1: Failing tests** with a bare app (`makeApp(undefined, { postsBooks: true })`) calling `postRevisable` through a tiny `PostCtx` built like `pending.ts`:
  - `first post` → 1 entry, fingerprint stored.
  - `same content posts nothing` → second call returns 0.
  - `changed content reverses and reposts` → 2 new entries; reversal has `edit_reversal = 1`, date = old date; trial balance equals the new content only.
  - `several edits post once` → content A posted, change to B then C without posting, one run → exactly one reversal + one C entry.
  - `delete reverses` → `wanted: null` → 1 reversal; `liveEntry` null afterwards.
  - `late edit pair is visible` → lock date set after the first post's date; edit → reversal and new entry dated lock+1; `hideEditHistory` does **not** hide them.
  - `same-date pair hidden` → query journal list with `hideEditHistory()` shows only the live entry.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Pass. **Step 5:** Commit `feat(books-edit): reverse-and-repost posting core`.

### Task 3: Rules use the core

**Files:**
- Modify: `packages/server/src/books/rules.ts` (`postSupplierBills`, `postSupplierPayments`, `postExpenses`; new `postManualJournals`), `packages/server/src/books/pending.ts` (call `postManualJournals` after `postExpenses`)
- Test: `packages/server/test/books-edit-posting.test.ts`

**Interfaces — Consumes:** `postRevisable`. **Produces:** `postManualJournals(c: PostCtx): number`.
- Bills: drafts post nothing; `status='posted'` and `deleted_at IS NULL` → wanted from `lines_json`; `deleted_at` set or `status='cancelled'` (new voids) → `null`. Legacy cancelled bills that already have a `bill_cancel:<id>` entry are skipped entirely. keyBase `supplier_bill:<id>` (legacy key `supplier_bill:<id>` counts as k=0).
- Payments: keyBase `supplier_payment:<id>`; deleted → null. Expenses: keyBase `expense:<id>`, lines from `lines_json`, deleted → null. Manual journals: keyBase `manual:<id>`, `sourceType: "manual"`, published & not deleted → wanted; lines keep `customerId/supplierId/documentId/vatBox/memo`.
- Selection must find items whose live fingerprint may differ cheaply: select items with `updated_at` > their live entry's `created_at`, or with no live entry, or deleted with a live entry.

- [ ] **Step 1: Failing tests** (helpers as `payables-bills.test.ts`): `edited bill reposts` (change a line from RENT 10000 to 12000 via SQL update of `lines_json` + `updated_at`, run `postPending`, assert `byCode` of live entry `{6010: 12000, 1300: 600, 2000: -12600}` and trial balance), `voided bill reverses on bill date`, `deleted expense reverses`, `edited payment reposts`, `published manual journal posts and keeps number`, `legacy cancelled bill posts nothing new`, `draft bill posts nothing`.
- [ ] **Step 2–4:** FAIL → implement → PASS; whole suite `npx vitest run packages/server` green.
- [ ] **Step 5:** Commit `feat(books-edit): bills, payments, expenses and manual journals post by revision`.

### Task 4: Bills — draft, edit, void, delete, clone

**Files:**
- Modify: `packages/server/src/payables/bills.ts`, `packages/server/src/payables/ledger.ts`, `packages/server/src/vat/figures.ts` (drafts/deleted excluded), `packages/server/src/routes/payables.ts`
- Test: `packages/server/test/bills-edit.test.ts`

**Interfaces — Produces:**
- `createBill(db, input, userId)` accepts `status` (`draft` | `posted`); `updateBill(db: Db, id: string, input: unknown, userId: string): BillOut`; `voidBill(db, id, reason: string, userId)` (replaces `cancelBill`; sets `status='cancelled'`, `cancel_reason`, `cancelled_at`); `deleteBill(db, id, userId): void` (draft → hard delete row and lines; open/void → `deleted_at`); `cloneBill(db, id, userId): BillOut` (new draft, today, same supplier/lines, `supplier_invoice_no` = original + ` (copy)`); `writeBillLines(db, billId)` rebuilds `supplier_bill_lines` from `lines_json` (called by save and by sync apply, Task 9).
- `billOut` gains `revision`, `displayStatus: "draft"|"open"|"overdue"|"partially_paid"|"paid"|"void"` (overdue = open, owed > 0, due date < today Dubai).
- Guards: lock (old and new date); edit total < `paidFils` → 409 `Payments of AED x are applied to this bill`; void/delete with `paidFils > 0` → 409 `Remove the payments first`; void/delete need `books.delete`; draft can't be allocated (`supplierItems` excludes drafts and deleted).
- Routes: `POST /api/bills` (status), `PUT /api/bills/:id`, `POST /api/bills/:id/void` `{ reason }`, `DELETE /api/bills/:id`, `POST /api/bills/:id/clone`, `POST /api/bills/bulk` `{ action: "delete"|"void", ids: string[], reason? }` → `{ done: string[], failed: { id, number, reason }[] }` (each bill in its own transaction). `POST /api/bills/:id/cancel` stays as an alias of void for old PCs.
- `listBills` takes `{ supplierId?, status?: displayStatus | "all", q?, from?, to? }`; excludes `deleted_at`.

- [ ] **Step 1: Failing tests:** `draft is owed nothing and posts nothing`, `edit changes lines and books`, `edit below paid refused`, `void keeps it listed as void`, `delete hides it and reverses`, `paid bill can't be voided or deleted`, `locked bill can't be edited`, `edit can't move date into lock`, `clone makes a draft`, `bulk delete reports each` (3 bills, one paid → `done` 2, `failed[0].reason` = `Remove the payments first`), `user without books.delete can't void` (403), `duplicate supplier invoice check ignores drafts`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`npx vitest run packages/server`).
- [ ] **Step 5:** Commit `feat(books-edit): bills draft, edit, void, delete, clone, bulk`.

### Task 5: Expenses — lines, edit, delete, clone

**Files:**
- Modify: `packages/server/src/payables/money.ts`, `packages/server/src/payables/reconcile.ts` (bank-line expense uses lines), `packages/server/src/routes/payables.ts`
- Test: `packages/server/test/expenses-edit.test.ts`

**Interfaces — Produces:** `createExpense` takes `lines`; `updateExpense(db, id, input, userId)`, `deleteExpense(db, id, userId)`, `cloneExpense(db, id, userId)` (new expense dated today, new number); `isReconciled(db, sourceType, sourceId): boolean` in `reconcile.ts` — true when any `bank_lines.matched_line_id` points at a line of the live entry, or `bank_lines.expense_id = id`. Guard message: `This is matched in bank reconciliation: unmatch it first`. `expenseOut` gains `lines`, `revision`, `attachmentCount`. Routes: `PUT /api/expenses/:id`, `DELETE /api/expenses/:id`, `POST /api/expenses/:id/clone`, `POST /api/expenses/bulk` `{ action: "delete", ids }`.

- [ ] **Step 1: Failing tests:** `itemised expense posts each line`, `one-line expense input still works`, `edit reposts`, `delete reverses`, `bank-line expense delete` (refused while matched; after `POST /api/bank-lines/:id/unmatch` the delete works and the bank line has `expense_id` null), `locked expense refused`, `clone takes a new number`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(books-edit): itemised expenses with edit, delete, clone`.

### Task 6: Supplier payments — edit, delete, allocations

**Files:**
- Modify: `packages/server/src/payables/payments.ts`, `packages/server/src/routes/payables.ts`
- Test: `packages/server/test/payments-edit.test.ts`

**Interfaces — Produces:** `updatePayment(db, id, input, userId)` (fields of `supplierPaymentEditSchema`; amount < allocated → 409 `AED x of this payment is applied to bills: remove those first`); `deletePayment(db, id, userId)` (deletes its allocations, sets `deleted_at`); `setAllocations(db, id, input: { allocations: PayableTarget[] }, userId)` replaces all allocations (validated like `checkAllocations` with this payment's own current allocations added back to `owed`), and sets `keep_advance = 1` when the new total is less than before. `applyAdvances` skips payments with `keep_advance = 1`; `allocatePayment`/`setAllocations` adding allocations sets `keep_advance = 0` when nothing is left unallocated. Guards: lock; reconciled (`isReconciled`); cheque cleared (`cheque_clearances.payment_id`) → `This cheque has cleared: it can't be changed`. `listPayments` excludes deleted; takes `{ supplierId?, q?, from?, to? }`. Routes: `GET /api/supplier-payments` (all suppliers when no id), `PUT /api/supplier-payments/:id`, `DELETE /api/supplier-payments/:id`, `PUT /api/supplier-payments/:id/allocations`.

- [ ] **Step 1: Failing tests:** `edit amount reposts`, `amount below allocated refused`, `delete makes bills owed again` (bill `displayStatus` back to `open`), `replace allocations`, `kept advance is not auto-applied` (remove allocation → new bill → payment still unallocated), `cleared cheque refused`, `reconciled payment refused`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(books-edit): edit and delete supplier payments and their allocations`.

### Task 7: Manual journals

**Files:**
- Create: `packages/server/src/books/manual.ts`
- Modify: `packages/server/src/books/journals.ts` (manual drafts no longer use `journal_drafts`; `postDraft`/`reverseEntry` stay for `opening`/`revaluation` only), `packages/server/src/routes/books.ts`
- Test: `packages/server/test/manual-journals.test.ts`

**Interfaces — Produces:** `saveManualJournal(db, input: unknown, userId, numbers?: NumberSource, id?: string): Promise<ManualJournalOut>` (create or update; checks at save: `journalDraftSchema` balance, `checkAccounts`, `checkNotLocked` on old and new date; a number from the `manual_journal` series is taken at first publish); `deleteManualJournal(db, id, userId)` (draft → hard delete; published → `deleted_at`, needs `books.delete`); `cloneManualJournal(db, id, userId)` (new draft, today); `reverseManualJournal(db, id, date: string, userId)` (new **published** journal with debits/credits swapped, `reverses_journal_id = id`, narration `Reversal of <number>: …`); `listManualJournals(db, { status?, q?, from?, to? })`; `ManualJournalOut = { id, number, date, narration, status, lines, totalFils, revision, reversesJournalId, reversedBy: { id, number }[], attachmentCount, createdBy, updatedAt }`. Works on a linked PC (no `NOT_HERE`). Routes: `GET/POST /api/manual-journals`, `GET/PUT/DELETE /api/manual-journals/:id`, `POST /api/manual-journals/:id/clone`, `POST /api/manual-journals/:id/reverse` `{ date }`, `POST /api/manual-journals/bulk` `{ action: "delete", ids }`.

- [ ] **Step 1: Failing tests:** `publish posts once at the posting place`, `linked PC can publish` (app without `postsBooks` returns 200, nothing posted there), `edit keeps number and reposts`, `delete reverses`, `unbalanced refused at save`, `locked date refused`, `reverse makes a new journal that can itself be deleted`, `migrated JV journal edits` (from Task 1 fixture style), `VAT-tagged line keeps vatBox after edit`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(books-edit): manual journals as editable items`.

### Task 8: Attachments, history and hiding edit history in reports

**Files:**
- Create: `packages/server/src/attachments.ts`, `packages/server/src/routes/attachments.ts` (register in `app.ts`)
- Modify: `packages/server/src/books/reports.ts` (`ledger`, `journals` list, drill-downs take `showHistory?: boolean`, default hides with `hideEditHistory()`), `packages/server/src/routes/books.ts` (query `history=1`), `packages/server/src/routes/settings.ts` (`GET /api/audit?entity=&entityId=` filter if missing)
- Test: `packages/server/test/attachments-history.test.ts`

**Interfaces — Produces:** routes `GET /api/attachments?ownerType=&ownerId=` → `{ attachments: { id, fileName, mime, size, createdAt }[] }`, `GET /api/attachments/:id` (file), `POST /api/attachments` `{ ownerType, ownerId, fileName, dataUrl }` (bodyLimit 6 MB, max 10 per item, mime image/* or application/pdf), `DELETE /api/attachments/:id`. Rights follow the owner's area (`payables.manage` / `books.post`). `GET /api/expenses/:id/photo` keeps working (first attachment). Audit entries for items use `entity` = `supplier_bill` | `expense` | `supplier_payment` | `manual_journal`.

- [ ] **Step 1: Failing tests:** `attach and list`, `pdf allowed, exe refused`, `11th file refused`, `old expense photo route still works`, `ledger hides same-date edit pairs by default and shows them with history=1`, `trial balance unchanged either way`, `audit lists an item's edits`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(books-edit): attachments, item history, hidden edit history`.

### Task 9: Sync — editable tables and the cloud referee

**Files:**
- Modify: `packages/sync/src/apply.ts`, `packages/server/src/payables/payments.ts` (export `settleSupplier(db, supplierId): { trimmed: {paymentId, target, id, fils}[]; revived: string[] }`)
- Test: `packages/sync/test/books-edit-sync.test.ts`

**Interfaces — Produces:** `IssueKind` gains `"allocation_trimmed" | "void_undone" | "edit_on_deleted"`. After applying, for touched suppliers (bills, payments, allocations changed): at the cloud only, `settleSupplier` (1) a bill voided/deleted with allocations is revived (`status='posted'`, `deleted_at` null) → issue `void_undone` to the device that voided it: `Bill <no> was paid on another computer, so it is open again.`; (2) allocations over what a bill or payment has are cut, newest first → issue `allocation_trimmed`: `AED x of payment <no> no longer fit bill <no>; it stays as an advance.` Both as the cloud's own changes (like `releaseOverpayment`). An update arriving for a row whose `deleted_at` is set here keeps it deleted → issue `edit_on_deleted`. `supplier_bills` arriving with `lines_json` → `writeBillLines` on both sides (via `touched`).

- [ ] **Step 1: Failing tests** with the two-PC + cloud helpers in `packages/sync/test/helpers.ts`: `bill edited on two PCs: later save wins whole lines`, `void vs pay offline → bill open, issue to voider`, `two payments over-allocate one bill → trimmed, advance kept`, `edit vs delete → stays deleted, issue`, `bill lines rebuilt on PC after sync`, `manual journal published offline on a PC posts at the cloud once`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`npx vitest run packages/sync`). **Step 5:** Commit `feat(books-edit): sync editable money items; cloud settles clashes`.

### Task 10: Zoho list shell and Bills screens

**Files:**
- Create: `apps/desktop/src/renderer/components/ItemList.tsx`, `components/ItemHistory.tsx`, `components/Attachments.tsx`, `pages/payables/BillEditor.tsx`
- Modify: `pages/payables/BillsPage.tsx`, `App.tsx` (routes `/bills/new`, `/bills/:id/edit`), `lib` API helpers

**Interfaces — Produces:** `<ItemList<T> tabs={{key,label}[]} columns rows={T[]} rowKey search onSearch selected onSelect bulkActions={{label, danger?, run(ids)}[]} detail={(row) => ReactNode} />` — status tabs, search box, date range, tick column with select-all, a bulk bar when ticks exist, and a right-hand detail pane (≥1280 px; below it opens full width). Detail pane header: `[Edit] [Record payment] [⋯]` menu (Clone · Void · Delete); tabs Details · History · Attachments. Bills list columns: Bill # (supplier invoice no.), Supplier, Date, Due, Amount, Balance due, Status. Editor: supplier, Bill #, bill date, due date (defaults from supplier terms), lines (account, description, net, VAT), notes, attachments; buttons **Save as draft** / **Save as open**. Bulk/void/delete hidden without `books.delete`; void asks for a reason. "Record payment" opens the existing payment form with the bill pre-ticked.

- [ ] **Step 1:** Build; `npm run typecheck`; drive by hand with `npm run dev` on a fresh `FFGP_USER_DATA`: create draft → open → edit → record payment → try void (refused message shown) → delete payment (Task 12 screen can be a stub link) → void.
- [ ] **Step 2:** Commit `feat(books-edit): Zoho-style bills list and editor`.

### Task 11: Expenses and Payments made screens

**Files:**
- Create: `pages/payables/ExpenseEditor.tsx`, `pages/payables/PaymentsMadePage.tsx`
- Modify: `pages/payables/ExpensesPage.tsx`, `pages/payables/SupplierPage.tsx` (payments link to the new pane), `App.tsx` (`/expenses/new`, `/expenses/:id/edit`, `/payments-made`), menu (Finance → "Payments made")

**Interfaces — Consumes:** `ItemList`, `ItemHistory`, `Attachments`. Expense editor: date, paid from, payee, reference, an "Itemise" toggle (off = one line as today), lines, attachments. Payments made pane: details, allocations table with editable amounts and "Remove", Edit, `⋯` Delete; refused actions show the server message.

- [ ] **Step 1:** Build, typecheck, drive by hand (itemised expense, edit, clone, delete; payment edit amount, remove allocation, delete).
- [ ] **Step 2:** Commit `feat(books-edit): expenses and payments made screens`.

### Task 12: Manual journal screens and "Show edit history"

**Files:**
- Modify: `pages/books/JournalsPage.tsx` (Manual journals tab using `ItemList`; "All entries" tab keeps the full journal list with a **Show edit history** tick), `pages/books/JournalEditor.tsx` (draft/publish, edit published, attachments), `pages/books/ReportPage.tsx` (general ledger tick), `App.tsx`

- [ ] **Step 1:** Build, typecheck, drive by hand: draft → publish (MJ number) → edit → ledger shows only current version; tick shows the pair; reverse → new journal; delete.
- [ ] **Step 2:** Commit `feat(books-edit): manual journal screens and edit history tick`.

### Task 13: End-to-end suite and full verification

**Files:**
- Create: `playwright.booksedit.config.ts` (copy of `playwright.cancel.config.ts`, `testMatch: "books-edit.spec.ts"`, own temp data dir, ports 4781/5181), `apps/desktop/test/books-edit.spec.ts`
- Modify: root `package.json` (`"e2e:booksedit"`), `apps/desktop/src/renderer/help` (a "Changing bills, expenses and journals" guide)

- [ ] **Step 1: Write the e2e** (owner signs in, books start date set): create bill as draft → save as open → edit amount → record payment → void refused → delete payment → void; itemised expense → edit → delete; manual journal publish → edit → general ledger shows one entry, tick shows three; bulk delete two expenses; screenshots at 1366 px into `test-results/`.
- [ ] **Step 2:** `caffeinate -ims npm run e2e:booksedit` → PASS.
- [ ] **Step 3:** `caffeinate -ims sh -c 'npm run typecheck && npm test && npm run build --workspaces --if-present'` → all green; then every e2e suite (`npm run e2e`, `e2e:books`, `e2e:payables`, `e2e:sync`, `e2e:cloud`, `e2e:vat`, `e2e:roles`, `e2e:cancel`, `e2e:archive`, `e2e:dates`, `e2e:electron` and the rest listed in `package.json`) → PASS.
- [ ] **Step 4:** Commit `test(books-edit): e2e suite and help guide`.
