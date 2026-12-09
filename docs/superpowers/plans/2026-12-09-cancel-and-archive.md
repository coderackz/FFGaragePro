# Cancel & Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cancel estimates, job cards and invoices with a remark (never deleting them), and edit, transfer, archive, restore and delete customers and vehicles, without breaking the books, VAT, stock, sync or a vehicle's history.

**Architecture:** Cancel = three columns on `documents` (plus which status it was cancelled from), not a new status; stock already follows a job card's lines (`reconcileDocumentStock`), so a cancelled job card simply wants only the lines the user kept. An issued invoice is cancelled by issuing a full credit note through the same code as the credit-note route. Customers and vehicles get `archived_at`; delete is allowed only without history. Sync conflicts are refereed at the cloud in `packages/sync/src/apply.ts` like the existing frozen-invoice rules.

**Tech Stack:** Fastify + node:sqlite (packages/server), zod schemas (packages/shared), offline sync (packages/sync), React/Tailwind/Electron (apps/desktop), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-cancel-and-archive-design.md` (approved 2026-12-09; option A: per-part "return to shelf" ticks for In progress / QC job cards).

## Global Constraints

- Nothing with history is ever deleted; documents are never deleted; no "un-cancel".
- A remark is required to cancel (trimmed, 1–500 characters); it is stored as `cancel_remark` and, for an issued invoice, is the credit note's reason.
- Rights (the code's action names): cancel estimate/job card = `jobs.edit`; cancel draft invoice = `invoices.edit`; cancel issued invoice = `credit_notes.issue`; edit/transfer/archive/restore/delete customer or vehicle = `customers.edit`. Every new route gets its rule in `ROUTE_ACCESS` (`packages/server/src/access.ts`); the access-baseline fixture changes only by the new routes.
- Cancellable from: estimate `draft|sent|approved`; job card `open|approved|in_progress|qc`; invoice `draft` (invoices.edit) or `issued|part_paid|paid` (credit_notes.issue). Never a credit note; never estimate `converted`, job card `completed|converted`.
- A cancelled record keeps its number, shows **Cancelled** whatever its status, and is read-only (every mutating document route refuses it with 409 code `cancelled`, "`<number>` was cancelled"); printing stays allowed.
- Lists, dashboards, pickers, convert and "awaiting" lists hide cancelled records by default; the vehicle's history, the customer page and list search show them, marked Cancelled.
- Archived customers/vehicles are hidden from lists and pickers by default, can't be put on new documents, still show on existing ones.
- Every cancel, archive, restore, delete and transfer writes an audit row (`document.cancel`, `customer.archive|restore|delete`, `vehicle.archive|restore|delete|transfer`).
- One migration (36); cloud deploys before PCs.
- Plain words on screens; no new icons on document screens.

## Review Focus

1. Cancelling twice (double click, or two PCs) — the second is refused "already cancelled" and stock is not returned twice. → Task 2 test `cancel twice is refused and stock moves once`.
2. A whitespace-only remark — refused with "Say why it's being cancelled". → Task 2 test `blank remark is refused`.
3. Cancelling an issued invoice that is already fully credited — no new credit note, just marked cancelled. → Task 3 test `fully credited invoice cancels without a credit note`.
4. An archived customer or vehicle used on a new document, as a transfer target, or for a new vehicle (old screen / direct API) — refused "`<name>` is archived — restore them first". → Task 6 test `archived customer or vehicle can't be used`.
5. A job card cancelled In progress with a tyre/battery (tracked unit) line unticked — the unit stays fitted to the cancelled job; ticked unit lines free their units. → Task 2 test `kept tracked unit stays fitted, returned one is freed`.

---

### Task 1: Migration 36 and shared definitions

**Files:**
- Modify: `packages/server/src/migrations.ts` (append migration 36)
- Modify: `packages/shared/src/rules.ts` (cancellable statuses), `packages/shared/src/schemas.ts` (cancel schema), `packages/sync/src/apply.ts` (`IssueKind` only)
- Test: `packages/server/src/cancel-migration.test.ts`

**Interfaces:**
- Produces (shared): `CANCELLABLE_FROM: Record<DocType, readonly string[]>` = `{ estimate: ["draft","sent","approved"], jobcard: ["open","approved","in_progress","qc"], invoice: ["draft","issued","part_paid","paid"], credit_note: [] }`; `cancelAction(type: DocType, status: string): Action` → `jobs.edit` | `invoices.edit` (draft) | `credit_notes.issue` (issued/part_paid/paid); `cancelSchema = z.object({ remark: z.string().trim().min(1, "Say why it's being cancelled").max(500), keepLineIds: z.array(z.string()).default([]) })`, `type CancelInput`.
- Produces (DB): `documents.cancelled_at TEXT`, `cancelled_by TEXT REFERENCES users(id)`, `cancel_remark TEXT`, `cancelled_from TEXT` (the status it was cancelled from — sync uses it); `document_lines.cancel_keep INTEGER NOT NULL DEFAULT 0` (1 = fitted/used, stays taken when its job card is cancelled); `customers.archived_at TEXT`, `vehicles.archived_at TEXT`; `documents_one_conversion` recreated as `ON documents(source_id) WHERE source_id IS NOT NULL AND type <> 'credit_note' AND cancelled_at IS NULL`; `sync_issues` kind CHECK gains `'cancel_dropped','delete_archived'` (rebuild exactly like migration 35, carrying `rowid`).
- Produces (sync): `IssueKind` gains `"cancel_dropped" | "delete_archived"`.

- [ ] **Step 1: Failing test** `cancel-migration.test.ts`: migrate to 35, insert a document, a line, a customer, a vehicle and sync_issues rows with rowids 5 and 9; migrate to 36; assert the new columns exist with defaults (null / 0), the rowids survive, a `cancel_dropped` issue inserts, and two invoices with the same `source_id` are allowed when one has `cancelled_at` set but not when neither has.
- [ ] **Step 2:** `npx vitest run packages/server/src/cancel-migration.test.ts` → FAIL.
- [ ] **Step 3:** Write migration 36. Drop the sync triggers of `documents`, `document_lines`, `customers`, `vehicles` first, as migration 33 does (the app re-creates them with the new columns at start). Add the shared definitions.
- [ ] **Step 4:** Test → PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(cancel): migration 36 — cancel and archive columns`.

### Task 2: Cancel estimates, job cards and draft invoices (server)

**Files:**
- Create: `packages/server/src/cancel.ts` (the rules), `packages/server/src/cancel.test.ts`
- Modify: `packages/server/src/routes/documents.ts` (routes, read-only guard, `full()` output, signing link), `packages/server/src/stock.ts` (`reconcileDocumentStock`), `packages/server/src/units.ts` (`reconcileDocumentUnits`), `packages/server/src/access.ts` (+ baseline fixture), `packages/server/src/books/rules.ts` + `books/post.ts` (write-off)

**Interfaces:**
- Consumes: Task 1's columns, `CANCELLABLE_FROM`, `cancelAction`, `cancelSchema`.
- Produces:
  - `GET /api/documents/:id/cancel-check` (rule `"self"`; view of the type) → `{ allowed: boolean; reason: string | null; needs: Action; parts: { lineId: string; description: string; qty: number }[]; ordered: { poNumber: string; supplier: string; description: string; qty: number }[]; requestsToCancel: number; linked: string | null; creditNote: { creditFils: number; paidFils: number; leavesCreditFils: number } | null }`. `parts` is filled only for a job card In progress or QC (its stocked, garage-supplied part lines). `ordered` = PO lines with `job_document_id` = this job on a PO with a supplier that isn't cancelled. `requestsToCancel` = open/quoted requests (PO with no supplier, status draft) holding lines for this job. `creditNote` only for an issued invoice (filled in Task 3; null here).
  - `POST /api/documents/:id/cancel` (rule `"self"`) body `cancelSchema` → `{ document }`. Checks `cancelAction(type, status)`; refuses a status not in `CANCELLABLE_FROM` (409 "`<number>` is `<status label>` — cancel the newer record instead"; for a converted job card "…cancel its invoice instead"); refuses an already cancelled one (409 code `cancelled`, "`<number>` was already cancelled"). `keepLineIds` only counts for job cards In progress/QC (ignored otherwise; ids not on the job → 400).
  - Document JSON (`full()` and list rows) gains `cancelled: { at: string; byName: string; remark: string } | null`; `full()` also gains `linkedCancelled: string | null` ("Its estimate was cancelled" / "Its job card was cancelled") for the estimate↔job card pair (`source_id` or `for_job_id`).
- Behaviour on cancel, in one transaction: set `cancelled_at/by/remark/from`; set `cancel_keep = 1` on kept lines; for a job card call `reconcileDocumentStock` (block: false); remove this job's lines from open requests, cancelling a request left with no lines; a draft invoice made from a job card puts the job card back to `completed`; audit `document.cancel` `{ number, from, remark, kept: n, returned: n }`.
- `reconcileDocumentStock`: a cancelled job card wants only its `cancel_keep = 1` lines. `reconcileDocumentUnits`: a cancelled job card holds only units on kept lines.
- Read-only guard `refuseCancelled(doc)` at the top of every mutating document route except `POST /:id/prints` and `/cancel`; the public signing GET/POST on a cancelled estimate → 410 "This estimate was cancelled".
- Books `postCancelledJobs(c: PostCtx): number` (source type `job_cancel`, postKey `job_cancel:<job>:<k>`): a cancelled job card's remaining WIP balance → Dr `stock_adjustments` / Cr `wip` (that job), dated its cancel day; register it next to `postCogs`.

- [ ] **Step 1: Failing tests** in `cancel.test.ts` (use the existing server test helpers that build an app with an Owner and an Advisor):
  - `cancels an estimate with a remark` → 200; status unchanged; `cancelled.remark` = "Customer declined"; `GET /api/documents?type=estimate` no longer lists it (list behaviour lands in Task 4 — assert only the document JSON here).
  - `blank remark is refused` → `"   "` gives 400 "Say why it's being cancelled".
  - `cancel twice is refused and stock moves once` → second call 409 code `cancelled`; `stock_movements` for the job unchanged by the second call.
  - `approved job card returns every part` → on_hand back to before; WIP for the job nets to 0 after `postAll`.
  - `in-progress job card keeps unticked parts` → keep line A, return line B: on_hand of A stays down, B back; books: `job_cancel` entry Dr stock adjustments = A's cost.
  - `kept tracked unit stays fitted, returned one is freed` → unit on the kept line still fitted to the job; unit on the returned line free.
  - `open requests for the job are cancelled, ordered POs are only listed` → cancel-check lists the PO line under `ordered`, `requestsToCancel: 1`; after cancel the request is cancelled and the PO untouched.
  - `converted job card and completed job card can't be cancelled`; `credit note can't be cancelled`.
  - `cancelled document is read-only` → PATCH lines, approve, step, convert, issue each give 409 code `cancelled`; prints still 200.
  - `draft invoice from a job card: cancelling it puts the job card back to completed and it can be invoiced again`.
  - `estimate↔job card pair shows the note` → job card's `linkedCancelled` = "Its estimate was cancelled".
  - `signing link on a cancelled estimate` → 410 "This estimate was cancelled".
  - Rights: Advisor cancels a job card (jobs.edit) 200; a role without jobs.edit 403; draft invoice needs invoices.edit.
- [ ] **Step 2:** `npx vitest run packages/server/src/cancel.test.ts` → FAIL.
- [ ] **Step 3:** Implement as above. Keep the rules in `cancel.ts` (`cancelCheck(db, docId, user)`, `cancelDocument(db, docId, input, user)`); routes stay thin.
- [ ] **Step 4:** Tests → PASS; `npx vitest run packages/server` (access-baseline must change only by the two new routes); typecheck.
- [ ] **Step 5:** Commit `feat(cancel): cancel estimates, job cards and draft invoices with a remark`.

### Task 3: Cancel an issued invoice (automatic credit note)

**Files:**
- Modify: `packages/server/src/routes/documents.ts` (extract the credit-note body into `issueCreditNote`), `packages/server/src/cancel.ts`
- Test: `packages/server/src/cancel-invoice.test.ts`

**Interfaces:**
- Produces: `issueCreditNote(db, inv: DocRow, input: CreditNoteInput, user, reserved): string` (the credit note id) used by both `POST /:id/credit-notes` and cancel — same numbers (`reserveNumber(numbers, "credit_note")` before the transaction), same stock returns (`returnToStock: true`), same `releaseOverpayment`.
- Cancel of `issued|part_paid|paid`: needs `credit_notes.issue`; credits everything left (`creditLines(inv, undefined)`); reason = the remark; then sets the cancel fields. Already fully credited → no credit note, cancel fields only. `full()` of a cancelled invoice gains `cancelledBy: { creditNote: "CN-…" } | null` (screen: "Cancelled — credited by CN-…").
- `cancel-check` `creditNote` = `{ creditFils: left to credit, paidFils, leavesCreditFils: max(0, paid − (gross − credited − left)) }`.

- [ ] **Step 1: Failing tests:** `cancels an issued invoice with a full credit note` (CN gross = invoice gross, reason = remark, stock back, VAT return nets to 0); `paid invoice leaves the customer in credit` (customer balance = −paid; cancel-check `leavesCreditFils` = paid); `part-credited invoice: the credit note covers what is left`; `fully credited invoice cancels without a credit note`; `an Advisor without credit_notes.issue gets 403`; the existing credit-note tests still pass unchanged.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run packages/server` → PASS; typecheck.
- [ ] **Step 5:** Commit `feat(cancel): cancelling an issued invoice issues a full credit note`.

### Task 4: Cancelled records drop out of open work

**Files:**
- Modify: `packages/server/src/routes/documents.ts` (`GET /api/documents`), `routes/parts.ts:92`, `routes/purchases.ts:44,425`, `routes/documents.ts:204`, `messages/reminders.ts:36`, any other query that means "unfinished estimate/job card/draft invoice" (grep `FROM documents` with status filters)
- Test: `packages/server/src/cancel-lists.test.ts`

**Interfaces:**
- `GET /api/documents` gains `cancelled?: "hide" | "show"`; default `hide`. List rows carry `cancelled` (Task 2's shape, `byName` may be omitted in lists).
- Pickers/sources: a cancelled job card isn't reserved stock (parts.ts), can't take a parts request (purchases.ts:425 → 409 "`<number>` was cancelled"), isn't an editable target (purchases.ts:44); payment reminders skip cancelled invoices.

- [ ] **Step 1: Failing tests:** `list hides cancelled by default and shows them with cancelled=show`; `customer and vehicle filters still hide unless asked`; `cancelled job card reserves no stock`; `no parts request on a cancelled job card`; `no reminder for a cancelled invoice`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run packages/server` → PASS.
- [ ] **Step 5:** Commit `feat(cancel): cancelled records leave open-work lists and pickers`.

### Task 5: Cancel on the screens

**Files:**
- Create: `apps/desktop/src/renderer/components/document/CancelDialog.tsx`, `apps/desktop/test/cancel.spec.ts`, `playwright.cancel.config.ts`; root script `e2e:cancel`
- Modify: `apps/desktop/src/renderer/pages/DocumentPage.tsx` (action bar **Cancel**, Cancelled banner, read-only), `pages/DocumentsPage.tsx` (a "Show cancelled" toggle; search sends `cancelled=show`), `pages/CustomerPage.tsx` (history sends `cancelled=show`), `components/ui.tsx` `StatusBadge` (a `cancelled` prop → "Cancelled"), `lib/types.ts`

**Interfaces:**
- Consumes: Tasks 2–4 endpoints and JSON.
- **Cancel** shows on the action bar when `cancel-check.allowed` would be true for the status and the user `can(cancelAction(type, status))`; it sits with the other secondary actions (no new icon).
- `CancelDialog`: title "Cancel `<number>`"; required "Remark" textarea ("Why is it being cancelled?"); for a job card In progress/QC a list "Parts on this job" with a "Return to shelf" tick per line, all ticked, and the hint "Untick parts that were fitted or used — they stay on this job as used."; `ordered` listed under "Parts already ordered for this job (the orders stay open):"; `requestsToCancel` → "`n` parts request(s) will be cancelled."; issued invoice → "This issues credit note for AED x." and, when `leavesCreditFils > 0`, "The customer has paid AED y, so they will be left with AED y in credit."; buttons "Keep it" / "Cancel `<doc label>`" (danger). Server errors as toasts; the dialog stays open.
- Banner on a cancelled document: "Cancelled by `<name>` on `<date>` — `<remark>`" (+ " · credited by CN-…" for an invoice); `linkedCancelled` as a muted note.

- [ ] **Step 1: Failing e2e** `cancel.spec.ts`: Owner makes a job card with two stocked parts, starts it (In progress), cancels it unticking one part with remark "Customer took the car away" → banner shows; the part list stock shows one part back; Job cards list hides it until "Show cancelled"; an issued invoice is cancelled → "credited by CN-" shown; screenshots `cancel-01-dialog.png`, `cancel-02-banner.png`.
- [ ] **Step 2:** `npm run e2e:cancel` → FAIL. **Step 3:** Implement. **Step 4:** PASS; look at the screenshots; `npm run e2e:document`, `npm run e2e:jobsteps` and the default `npm run e2e` suite (it holds the workflow spec) still pass.
- [ ] **Step 5:** Commit `feat(cancel): cancel button, dialog and cancelled banner`.

### Task 6: Customers and vehicles — archive, restore, delete, transfer (server)

**Files:**
- Create: `packages/server/src/archive.ts`, `packages/server/src/archive.test.ts`
- Modify: `packages/server/src/routes/customers.ts`, `routes/documents.ts` (create/patch refuse archived), `access.ts` (+ baseline fixture)

**Interfaces:**
- Produces:
  - `customerHistory(db, id): boolean` — any document, payment, receipt, message or journal line with that `customer_id`, a non-zero opening balance, or a vehicle with history. `vehicleHistory(db, id): boolean` — any document with that `vehicle_id`.
  - `openWork(db, { customerId? , vehicleId? }): string[]` — numbers of not-cancelled estimates `draft|sent|approved` and job cards `open|approved|in_progress|qc`.
  - Routes (all `customers.edit`): `POST /api/customers/:id/archive`, `POST /api/customers/:id/restore`, `DELETE /api/customers/:id`, `POST /api/vehicles/:id/archive`, `POST /api/vehicles/:id/restore`, `DELETE /api/vehicles/:id`.
  - Archive refused with open work: 409 "Finish or cancel `<numbers>` first". Archiving a customer archives their vehicles (same time). Restoring a customer leaves vehicles archived. Restoring a vehicle of an archived customer: 409 "Restore `<customer>` first". An archived customer with a balance can be archived; the response carries `balanceFils` so the screen can warn.
  - Delete refused with history: 409 "`<name>` has history — archive it instead". Deleting a customer deletes their contacts, their (history-less) vehicles and those vehicles' files; deleting a vehicle deletes its files.
  - `GET /api/customers` and `GET /api/vehicles` gain `archived?: "hide" | "show" | "only"` (default hide). `GET /api/customers/:id` returns all vehicles (archived marked) and adds `customer.archivedAt`, `customer.hasHistory`, `customer.openWork`, and per vehicle `archivedAt`, `hasHistory`, `openWork`. `GET /api/vehicles/:id` adds the same three.
  - Transfer = `PATCH /api/vehicles/:id` with a new `customerId`: refused when the vehicle or the target customer is archived; audit `vehicle.transfer` `{ plate, from, to }`; documents keep their `customer_id`.
  - `POST /api/documents`, a document's customer/vehicle change, and `POST /api/vehicles` refuse an archived customer or vehicle: 409 "`<name or plate>` is archived — restore them first".

- [ ] **Step 1: Failing tests:** `delete a customer without history`; `delete refused with history`; `archive refused with an open job card`; `archiving a customer archives their vehicles; restore brings back only the customer`; `restoring a vehicle of an archived customer is refused`; `archived hidden from lists and shown with archived=show`; `transfer moves the vehicle, past documents stay with the old customer, audit row written`; `archived customer or vehicle can't be used` (new document, transfer target, new vehicle); rights: role without customers.edit gets 403 on each new route.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run packages/server` → PASS.
- [ ] **Step 5:** Commit `feat(customers): archive, restore, delete and transfer`.

### Task 7: Customers and vehicles on the screens

**Files:**
- Create: `apps/desktop/src/renderer/components/VehicleHistoryModal.tsx`, `apps/desktop/test/archive.spec.ts`, `playwright.archive.config.ts`; root script `e2e:archive`
- Modify: `components/forms.tsx` (`VehicleFormModal`: an "Owner (customer)" `CustomerPicker` when editing, the warning), `pages/CustomerPage.tsx`, `pages/CustomersPage.tsx`, `pages/VehiclesPage.tsx`, `components/CustomerPicker.tsx` (never offers archived), `lib/types.ts`

**Interfaces:**
- `VehicleFormModal` (edit mode): "Owner (customer)" picker, required; when changed and `openWork.length`, the hint "`n` open estimate/job card(s) stay with `<old owner>`: `<numbers>`"; saving shows a toast "`<plate>` moved to `<new owner>`".
- Customer page header: **Archive** (or **Delete** when `!hasHistory`) and, when archived, an "Archived" badge and **Restore**. Vehicle rows: a row menu or buttons **History**, **Edit**, **Archive/Delete**, **Restore**. Confirm dialogs say what happens ("Archiving Ahmed also archives 2 vehicles. Their history stays."; balance warning "Ahmed still owes AED x."). Refusals as toasts.
- `VehicleHistoryModal`: `GET /api/documents?vehicleId=…&cancelled=show` — every document for the car under any owner, with the customer name column.
- Customers and Vehicles lists: a "Show archived" toggle (`archived=show`), archived rows marked "Archived".

- [ ] **Step 1: Failing e2e** `archive.spec.ts`: transfer a vehicle from Ahmed to Sara via Edit → Owner (an open job card warning shows); Ahmed's page still lists the old job card; Sara's vehicle History shows it; a new customer with no history is deleted; a customer with history is archived (and disappears from the Customers list and from the New job card picker), then restored; screenshots `archive-01-transfer.png`, `archive-02-customer.png`.
- [ ] **Step 2:** `npm run e2e:archive` → FAIL. **Step 3:** Implement. **Step 4:** PASS; look at the screenshots; `npm run e2e:vehicles` still passes.
- [ ] **Step 5:** Commit `feat(customers): edit owner, archive, restore and delete on the screens`.

### Task 8: Sync conflicts

**Files:**
- Modify: `packages/sync/src/apply.ts`
- Test: `packages/sync/src/cancel-sync.test.ts` (use the existing two-PC + cloud harness the sync tests use)

**Interfaces:**
- `ISSUED_INVOICE_FIELDS` gains `cancelled_at`, `cancelled_by`, `cancel_remark`, `cancelled_from` (an issued invoice's cancel syncs; its credit note syncs as its own document).
- At the cloud, a documents change that sets `cancelled_at` is **dropped** (fields logged back, issue `cancel_dropped`) when the record moved on: estimate now `converted`; job card now `completed|converted`; `cancelled_from = 'draft'` invoice now not draft. Message: "`<number>` was `<converted|completed|issued>` on another PC, so it wasn't cancelled."
- At the cloud, a finishing change (estimate → converted, job card → completed/converted, draft invoice → issued, or a new document whose `source_id` is the cancelled record) arriving for a record already cancelled **wins**: the cancel fields are cleared (logged so PCs get it) with the same issue. Stock then follows through the existing `reconcileStock`.
- At the cloud, a **delete** of a customer or vehicle that now has rows referring to it (documents, vehicles, payments, receipts, messages) becomes an archive: `archived_at` set, the whole row logged so the deleting PC gets it back, issue `delete_archived` "`<name>` was deleted on `<from>` but has work from another PC, so it was archived instead."
- At the cloud, a row arriving that refers to a customer or vehicle the cloud deleted: re-create it from that delete's stored row (the cloud's `change_log` delete entry holds it) with `archived_at` set, log it, same issue, then apply the row.

- [ ] **Step 1: Failing tests:** `cancel vs issued elsewhere: the issue wins`; `issued then cancel arrives: dropped with an issue`; `job card cancelled on PC1, converted on PC2: conversion wins and stock is taken again`; `issued invoice cancel syncs with its credit note`; `delete vs new job card: archived instead (both orders)`.
- [ ] **Step 2:** `npx vitest run packages/sync` → FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run packages/sync packages/server` → PASS.
- [ ] **Step 5:** Commit `feat(sync): cancel and delete conflicts refereed by the cloud`.

### Task 9: Help and whole-branch verification

**Files:**
- Modify: `apps/desktop/src/renderer/help/guides.ts` (a "Cancelling" section in the documents guide; "Archive, delete and move a car to a new owner" in the customers guide), `apps/desktop/test/nav.test.ts` if counts change

- [ ] `npm run typecheck`; `npx vitest run`; `npm run build --workspaces --if-present` — all clean.
- [ ] Every `e2e:*` suite one at a time under `caffeinate -ims` (including e2e:cancel, e2e:archive, e2e:sync, e2e:cloud, e2e:electron) — all pass; fix specs relying on lists that now hide cancelled/archived records.
- [ ] Commit `docs(help): cancelling, archiving and moving vehicles`; report. Merge and the cloud deploy (migration 36: cloud before PCs) follow the user's release steps.
