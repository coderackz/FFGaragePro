# Credit moves need Accounts or Admin — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Issuing a corrected invoice that moves held credit to another customer needs the new right `credit.move`, or an on-the-spot approval from someone who has it.

**Architecture:**
- A new right in packages/shared/src/roles.ts. Migration 39 gives it to the built-in `accountant` and `admin` roles, copying migration 37's `books.delete` loop.
- A check in the issue route (packages/server/src/routes/documents.ts) next to `checkCreditLimit`, using the existing `approvalBy`. The desktop issue call already goes through `approval.withApproval`, which opens the approval box for any refusal code ending in `_approval`.

**Tech Stack:** TypeScript, Fastify on node:sqlite, React, vitest, Playwright.

**Spec:** docs/superpowers/specs/2026-12-27-credit-move-approval-design.md

## Global Constraints

- Right key `credit.move`, label "Move credit between customers", needs the Invoices area (`"invoices"`).
- Built-in roles that get it: `accountant` (Admin / Accountant) and `admin` (Admin). The Owner has every action already. No other built-in role gets it, and custom roles are untouched.
- Refusal: HTTP 403, code `credit_move_approval`, message `Moving ${formatAED(moving)} of credit from ${A} to ${B} needs someone allowed to move credit`.
- Approver without the right: 403 `not_allowed_approval`, message `${name} isn't allowed to move credit`.
- Desktop note when the user lacks the right: "Needs approval from Accounts or Admin". It goes after the existing "AED x of credit will move from A to B" line.
- Audit: the existing `credit.transfer` entry gains `approvedBy` (the approver's name) when an approval was used.
- Only *issuing* is checked. Changing a corrected draft's customer stays as it is.
- Schema goes 38 → 39. The cloud deploys before PCs.
- Money is in integer fils. End every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A user with the right moves credit with no box and no `approvedBy`. Pinned in Task 2.
2. The same issue also goes over the credit limit, and the approver has `credit.move` but not `credit.override`. It is refused with the credit-limit message, nothing moves, and nothing is issued. Pinned in Task 2.
3. A corrected draft whose old customer has no credit left (`moving` is 0) issues without asking for approval, even when the customer changed. Pinned in Task 2.
4. A wrong password is refused, nothing is issued, and the login throttle counts the attempt, exactly as the credit-limit approval does. Pinned in Task 2.
5. An owner-edited `accountant` role that already has `credit.move` doesn't get it twice. Pinned in Task 1.

---

### Task 1: The right, starter roles and migration 39

**Files:**
- Modify: `packages/shared/src/roles.ts` (`Right`, `RIGHTS`, the `accountant` and `admin` entries of `BUILT_IN_ROLES`, and `ACTIONS` if rights are listed there)
- Modify: `packages/server/src/migrations.ts` (append `{ id: 39, … }`)
- Test: `packages/server/test/credit-move-migration.test.ts` (new); `packages/shared/test/roles.test.ts` if it exists, otherwise `packages/server/test/roles.test.ts`
- Update: any existing test that pins `SCHEMA_VERSION` or `MAX(id)` to 38, such as books-edit-migration.test.ts and refund-migration.test.ts. Change it to 39.

**Interfaces:**
- Produces: `Right` includes `"credit.move"`; `can(user, "credit.move")` works on server and desktop.

- [ ] **Step 1: Write the failing tests.**
  - `credit-move-migration.test.ts`, with a garage built at 38 the way books-edit-migration.test.ts builds one at 36:
    - "gives Move credit to the built-in Admin / Accountant and Admin roles only":
      - `rights(db,"accountant")` and `rights(db,"admin")` contain `"credit.move"`.
      - `rights(db,"advisor")` and `rights(db,"cashier")` don't.
      - A custom role's rights are unchanged.
      - `SCHEMA_VERSION` is 39.
    - "doesn't add it twice": an `accountant` role that already lists `credit.move` ends with exactly one.
  - In the roles test:
    - The starter `accountant` and `admin` roles contain `credit.move`.
    - `actionsFor("owner", null)` has `credit.move`.
    - `actionsFor("advisor", <starter advisor permissions>)` doesn't.
- [ ] **Step 2: Run them.** `npx vitest run packages/server/test/credit-move-migration.test.ts` and the roles test. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Add the right and its RIGHTS entry, exactly as in Global Constraints. Add it to the two starter roles.
  - Migration 39 copies migration 37's loop (`SELECT id, permissions FROM roles WHERE built_in IN ('accountant','admin')`, skip if present, append).
  - Check the role editor (apps/desktop/src/renderer/pages/roles/RoleEditor.tsx, summary.ts) lists RIGHTS without changes. If a summary maps rights to words, add `credit.move`.
- [ ] **Step 4: Run** the new tests, the updated migration tests, and `npx tsc --noEmit -p packages/shared` plus `-p packages/server`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(roles): Move credit between customers right, given to Admin / Accountant and Admin (migration 39)`

### Task 2: Issue checks the right; approval on the spot; audit names the approver

**Files:**
- Modify: `packages/server/src/routes/documents.ts`:
  - `approvalBy` (about line 150): add an optional `notAllowed?: (name: string) => string`, defaulting to today's text.
  - The issue block where `moveFrom`/`moving` are computed (about lines 1300–1325).
- Modify: `packages/server/src/credit-transfers.ts`: `transferCredit(db, from, to, amountFils, documentId, userId, approvedBy?: string)` adds `approvedBy` to the audit `after` only when given.
- Test: `packages/server/test/credit-transfers.test.ts`, as a new `describe("moving credit needs the Move credit right")`, using the existing helpers there to make a paid invoice, cancel it with a re-issue, and change the draft's customer.

**Interfaces:**
- Consumes: `can(user, "credit.move")` from Task 1; `input.approval` (the existing `approvalSchema` field on the issue body).

- [ ] **Step 1: Write the failing tests** (a Service Advisor user who has `invoices.issue` but not `credit.move`):
  - "an advisor's issue that moves credit is refused, and nothing is issued": 403, code `credit_move_approval`, message as in Global Constraints. The draft is still a draft, there's no `credit_transfers` row, and `held_fils` is unchanged.
  - "an Admin / Accountant approves on the spot": the same issue with `approval` of an accountant user succeeds. The transfer is made, and the `credit.transfer` audit `after.approvedBy` is the accountant's name.
  - "an approver without the right is refused": approval by another advisor gives 403 `not_allowed_approval` with the message `<name> isn't allowed to move credit`.
  - "a wrong password is refused" (Review Focus 4): nothing is issued.
  - "an accountant issuing it needs no approval" (Review Focus 1): it succeeds without `approval`, and the audit has no `approvedBy`.
  - "nothing to move, nothing to approve" (Review Focus 3): the old customer's credit was used elsewhere first, so `moving` is 0. The advisor issues without approval.
  - "over the credit limit as well" (Review Focus 2):
    - The new customer's limit is set so the issue is over it, with the `approve` rule.
    - An approver with `credit.move` but not `credit.override` is refused with the credit-limit refusal, and nothing is issued.
    - The Owner as approver passes both.
- [ ] **Step 2: Run them.** `npx vitest run packages/server/test/credit-transfers.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Right after `moving` is worked out and before `checkCreditLimit`: when `moving > 0` and `!can(user, "credit.move")`, call `approvalBy(input.approval, (u) => can(u, "credit.move"), () => new HttpError(403, <message>, "credit_move_approval"), (n) => \`${n} isn't allowed to move credit\`)`. Keep the returned name.
  - Pass that name to `transferCredit`.
  - `checkCreditLimit` stays as it is and receives the same `input.approval`.
- [ ] **Step 4: Run** credit-transfers.test.ts, cancel-reissue.test.ts, refunds.test.ts, and `npx tsc --noEmit -p packages/server`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(credit): moving credit at issue needs the Move credit right or an approval`

### Task 3: The issue window says it needs approval; e2e

**Files:**
- Modify: `apps/desktop/src/renderer/pages/DocumentPage.tsx`: the `onIssue` move line (about line 477, `… of credit will move from …`).
- Test: `apps/desktop/test/refund.spec.ts`: one more step, or a second `test(…)` in the same file if the first is long.

**Interfaces:**
- Consumes: `can("credit.move")` (the page's existing `can`), and the `credit_move_approval` refusal from Task 2, which the existing `approval.withApproval` already turns into the approval box.

- [ ] **Step 1: Write the failing e2e step.**
  - As the Owner: set up a paid invoice, cancel it with re-issue, change the corrected draft's customer, and add a Service Advisor user (POST /api/users).
  - Sign in as the advisor in a new page and open the draft. Click Issue.
  - The issue window shows "Needs approval from Accounts or Admin".
  - Confirm, and the Approval box opens with the message `Moving AED … of credit from … to … needs someone allowed to move credit.`
  - Enter the Owner's username and password and Approve. The invoice shows as issued, and the new customer's account card shows the credit moved in.
- [ ] **Step 2: Run** `npm run e2e:refund`. Expected: FAIL at the "Needs approval" text.
- [ ] **Step 3: Implement.** When the move line is shown and `!can("credit.move")`, append " Needs approval from Accounts or Admin." No other UI change.
- [ ] **Step 4: Run** `npm run e2e:refund`, `npm run e2e:cancel`, and `npx tsc --noEmit -p apps/desktop`. Expected: PASS.
- [ ] **Step 5: Add a release note** in `docs/release-notes/2026-12-cancel-refund-reissue.md`, under a new heading "Moving credit needs Accounts or Admin". It covers the new right, who has it, the approval box, and that the cloud updates (schema 39) before PCs. Commit: `feat(credit): issue window says a credit move needs Accounts or Admin; release note`.
