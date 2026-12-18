# PO parts into the catalogue, and the proforma invoice: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Typed PO lines can be linked to, or made into, catalogue parts while ordering or receiving, and estimates
and job cards print and send as a proforma invoice.

**Architecture:** One server rule, `linkPoLine`, in `packages/server/src/routes/purchases.ts`. It is used by a new
link route and by draft saves, and it also links the job card's line and re-reckons that job's stock. On the screen, a
`LinkPartDialog` is shared by the PO page and the Receive dialog. The proforma is an option on `renderDocumentHtml`,
plus a new message event `proforma`.

**Tech Stack:** Fastify and node:sqlite (server); React, TS and Tailwind (renderer); Vitest; Playwright.

**Spec:** `docs/superpowers/specs/2026-12-18-po-parts-and-proforma-design.md`

## Global Constraints

- No migration. `messages.event` is free text.
- Linking needs `purchases.manage`. Making a part needs `inventory.edit`, so advisors never see New part.
- A line is linkable only if all of these hold: no part, `condition = 'new'`, `received_qty = 0`, the PO isn't
  cancelled, and any job (`job_document_id`) is still changeable (not cancelled, not a converted job card, not a
  non-draft invoice).
- The proforma print says `PROFORMA INVOICE` and `This is not a tax invoice`. It is never counted as a print.
- Proforma message default subject: `Proforma invoice {doc_number} from {garage}`. Text: `Dear {contact}, please find
  attached proforma invoice {doc_number} for {plate}, total {amount}. {garage}, {garage_phone}`. Role `getsInvoices`.
  Label `Proforma invoice`.

## Review Focus

- Two lines on one PO tied to the same job card line are linked in turn. The second link has no part-less job line
  left to update and must not fail (Task 1 test "linking twice").
- A typed job line is ordered, then linked, then the job card is approved, then the part is received: stock ends at
  zero, never doubled (Task 1 test "job stock nets to zero").
- Linking to a tracked part (tyre or battery) before receiving: the Receive dialog must then ask for the codes
  (Task 3 refreshes `partTracking` from the PO after a link).
- Receive dialog: typed quantities and the invoice number survive a link made in the middle of the dialog (Task 3).
- A draft PO saved with a job line's part changed from none to a part links the job card line too (Task 1 test
  "draft save links the job line").

---

### Task 1: Server link rule and route

**Files:**
- Modify: `packages/server/src/routes/purchases.ts`
- Test: `packages/server/test/po-link.test.ts` (new)

**Interfaces:**
- Produces: `POST /api/purchase-orders/:id/lines/:lineId/link` with body `{ partId: string }`, returning
  `{ purchaseOrder }`. Each PO line in `full()` gets `linkable: boolean`.
- Internal: `linkable(line: PoLineRow, po: PoRow): string | null` (null if it may be linked, else the reason) and
  `linkPoLine(line: PoLineRow, partId: string, userId: string): void`.

- [ ] **Step 1: Write the failing tests** in `po-link.test.ts`, using the `world()` pattern from
  `parts-requests.test.ts`:
  - "links a typed line on a sent PO and receiving adds stock". POST a PO with a typed line (`partId: null`, qty 2,
    cost 1000), mark it sent, link it to `createPart(...)`. Expect `lines[0].partId === part.id` and `linkable ===
    false`. Receive 2, then expect `onHand === 2`.
  - "job stock nets to zero". A job card with a typed part line, then `/api/purchase-requests`, then `orderRequest`.
    Link the ordered line. Expect the job document's line 0 to have `partId === part.id`. `approveJob`, then expect
    `onHand === -2`. Receive 2, then expect `onHand === 0`.
  - "refuses": a received line gives 409 with a message containing "received"; a used line gives 400; a line whose job
    was converted to an invoice gives 409; a line that already has a part gives 409; an advisor gets 403; an unknown
    part gives 400.
  - "linking twice": two typed lines on one PO with no job, each linked, both get 200.
  - "draft save links the job line": a requested line on a job's request draft PO is PATCHed with `partId`. The job
    card line then has the part.
- [ ] **Step 2: Run** `npx vitest run packages/server/test/po-link.test.ts`. Expect FAIL (404 on the route).
- [ ] **Step 3: Implement.**
  - `linkable` follows the Global Constraints. Use `EDITABLE_DOCS` for the job check, and `refuseCancelled` is not
    needed.
  - `linkPoLine`:
    - `UPDATE po_lines SET part_id = ?, updated_at`.
    - `UPDATE document_lines SET part_id = ? WHERE po_line_id = ? AND part_id IS NULL AND condition = 'new' AND
      document_id IN (EDITABLE_DOCS)`.
    - For each distinct document touched, `touchDocument` and `reconcileDocumentStock(db, docId, userId)` (import it
      from `../stock`).
  - The route: `requireAction(user, "purchases.manage")`, `z.object({ partId: z.string().uuid() })`, a 404 for a
    missing PO or line, a 400 "Part not found", and a 409 or 400 from `linkable` (used → 400 "Used parts don't join
    the catalogue"). Then `linkPoLine` and `updateNet` inside `db.tx`.
  - In `replaceLines`: when `existing.get(line.id).part_id` is null and the input `partId` is set, run
    `linkPoLine` after the UPDATE. It throws the `linkable` reason if the line isn't linkable.
  - In `full()`, add `linkable: linkable(l, po) === null`.
- [ ] **Step 4: Run** `npx vitest run packages/server/test/po-link.test.ts packages/server/test/purchases.test.ts packages/server/test/parts-requests.test.ts`. Expect PASS.
- [ ] **Step 5: Commit** `feat(purchases): link a typed PO line to a catalogue part, and its job card line with it`.

### Task 2: Add to catalogue on the PO page

**Files:**
- Create: `apps/desktop/src/renderer/components/LinkPartDialog.tsx`
- Modify: `apps/desktop/src/renderer/components/inventoryForms.tsx` (`PartFormModal` gets a
  `prefill?: { name?: string; preferredSupplierId?: string | null }` prop, used only for a new part)
- Modify: `apps/desktop/src/renderer/pages/PurchaseOrderPage.tsx`
- Modify: `apps/desktop/src/renderer/lib/types.ts` (`PoLine.linkable?: boolean; condition?: "new" | "used"`)

**Interfaces:**
- Produces: `LinkPartDialog({ open, description, supplierId, onClose, onPicked }: { open: boolean; description:
  string; supplierId: string | null; onClose(): void; onPicked(part: Part): void | Promise<void> })`.
  - Title "Add to the catalogue".
  - It searches `/api/parts?q=<description>&limit=5`. If that finds nothing, it searches again with the longest word
    of 3+ letters.
  - The list is headed "Did you mean". Each part shows its number, name and a "Use this" button, under a
    `SearchInput` labelled "Search parts".
  - A "New part" button (only if `can("inventory.edit")`) opens `PartFormModal` with the prefill. A saved part goes to
    `onPicked`.
- On the PO page: a line with no part and (an editable PO, or `linkable`) shows a text button "Add to catalogue" under
  the description.
  - On an editable PO, `onPicked` calls `change(i, { partId, partNo, stocked })`.
  - Otherwise it posts the link route and calls `poQuery.setData`.

- [ ] **Step 1:** Build the dialog and the button.
- [ ] **Step 2:** Run `npm run typecheck`. Expect it to exit 0.
- [ ] **Step 3:** Commit `feat(purchases): Add to catalogue on a typed PO line`.

### Task 3: Second chance in the Receive dialog

**Files:**
- Modify: `apps/desktop/src/renderer/components/ReceiveDialog.tsx`, `PurchaseOrderPage.tsx` (pass
  `onLinked={(p) => poQuery.setData({ purchaseOrder: p })}`)

**Interfaces:**
- Consumes: `LinkPartDialog` and the link route from Tasks 1 and 2.
- `Row` gains `unlinked: boolean` (the line has no part and is `linkable`) and `oneOff: boolean`.
  - The reset effect runs only when `open` turns true.
  - A second effect on `po` refreshes each row's `unlinked` and `tracking` by `poLineId`, keeping the typed values.
- An unlinked row shows "Not in the catalogue" with "Add to catalogue" and a "One-off" toggle button (aria-pressed).
- "Record delivery" stays disabled while any row with qty > 0 is `unlinked && !oneOff`. A hint reads "Add each part
  to the catalogue, or mark it one-off".

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Run `npm run typecheck`. Expect it to exit 0.
- [ ] **Step 3:** Commit `feat(purchases): the Receive dialog asks about parts not in the catalogue`.

### Task 4: Proforma invoice

**Files:**
- Modify:
  - `packages/shared/src/messages.ts` (add `"proforma"` after `"estimate_resent"`, ROLE `getsInvoices`)
  - `packages/shared/src/message-texts.ts`
  - `apps/desktop/src/renderer/messages/labels.ts`
  - `apps/desktop/src/renderer/pages/settings/sections/MessagesSection.tsx` (description "A proforma invoice · to the
    invoices contacts · proforma PDF")
  - `apps/desktop/src/renderer/messages/triggers.ts` (`documentRequest` gets `withPdf` for `proforma` and renders
    `{ proforma: true }`)
  - `apps/desktop/src/renderer/print/templates.ts`
  - `apps/desktop/src/renderer/print/print.ts`
  - `apps/desktop/src/renderer/pages/DocumentPage.tsx`
- Test: `apps/desktop/test/templates.test.ts`

**Interfaces:**
- `renderDocumentHtml(doc, garage, settings, opts: { copy?: boolean; proforma?: boolean })`.
- `printProforma(doc, garage, settings, mode)` in `print.ts`.

- [ ] **Step 1: Write the failing test** "a job card prints as a priced proforma invoice".
  `renderDocumentHtml(SAMPLE_DOCUMENTS.jobcard, …, { proforma: true })`:
  - contains `PROFORMA INVOICE` and `This is not a tax invoice`;
  - contains the job's grand total via `money(totals.grossFils)` (from `formatAED`);
  - does not contain `JOB CARD`, `TAX INVOICE` or `Technician`;
  - contains the IBAN when bank settings are set.

  Second test: an estimate's proforma contains `Customer approval` and not `ESTIMATE`.
- [ ] **Step 2: Run** `npx vitest run apps/desktop/test/templates.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
  - With `proforma`, the template behaves as priced (non-job) for the head, rows and totals, with the title
    `PROFORMA INVOICE`. It adds `<div class="draft">This is not a tax invoice</div>` under the title.
  - It prints bank and terms as for an invoice, and the words block. Signatures are the estimate's (Customer approval
    and the garage). No watermark.
  - In `DocumentPage`, for an estimate or job card that isn't cancelled, a "Proforma" button opens a `Modal` titled
    "Proforma invoice" with Print, PDF and Send (Send needs `can("messages.send")`).
  - Each of those buttons saves first and reloads, as `onPrint` and `onSend` do. Send calls
    `askToSend(documentRequest("proforma", …, true))`.
- [ ] **Step 4: Run** `npx vitest run apps/desktop/test` and `npm run typecheck`. Expect PASS and exit 0.
- [ ] **Step 5: Commit** `feat(documents): proforma invoice from an estimate or job card`.

### Task 5: End-to-end check and full suite

**Files:**
- Create: `apps/desktop/test/po-parts.spec.ts`, `playwright.poparts.config.ts` (a copy of the used config on ports
  4781 and 5181, matching `po-parts.spec.ts`), and a root script `e2e:poparts`.

- [ ] **Step 1: Write the spec.**
  - Set up a garage, then make a supplier and a PO with a typed line "Brake pad front" through the API, and mark it
    sent.
  - Open the PO, click Receive delivery, and expect "Not in the catalogue". Expect Record delivery to be disabled.
  - Click Add to catalogue, then New part. Type part number "BP-221" and save.
  - Expect Record delivery to be enabled, with the quantity still as typed. Record it.
  - The Parts page shows BP-221 with on hand 2.
  - Proforma: on a job card, click Proforma, then PDF. Expect no error toast (the PDF opens through the print path).
- [ ] **Step 2:** Make sure the dev server ports in the config (4781 and 5181) are what `npm run dev:server` and
  `npm run web` use. Check how `vite.web.config.mts` picks its port, and copy the port settings from an existing
  config.
- [ ] **Step 3: Run** `npm run e2e:poparts`, `npm test`, `npm run typecheck`. Expect everything green.
- [ ] **Step 4: Commit** `test(e2e): PO parts into the catalogue and the proforma`.
