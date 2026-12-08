# Roles and permissions the Owner sets — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the three fixed roles with Owner-made roles (areas × No access/View/Edit, special rights, max discount), enforced by the server and followed by the screens.

**Architecture:** A synced `roles` table; `users.role` keeps holding a role **id** (the built-in ids are today's names, so existing rows and tests keep working). A role's stored permissions expand to the existing `Action` vocabulary (extended with view actions), so `requireAction(user, …)` stays the server's check; the subject changes from a role name to the signed-in user's permission set. Read access is enforced centrally: one route → rule table plus a Fastify hook, and the app refuses to start if any route has no rule.

**Tech Stack:** TypeScript, Fastify, node:sqlite, zod, React + Tailwind, Vitest, Playwright (Electron e2e).

**Spec:** `docs/superpowers/specs/2026-12-08-roles-permissions-design.md` (read it first; the "Calls settled after the builder check" section is binding).

## Global Constraints
- Work on a new branch `feature/roles` from `main` (66cee3e); commit after every task; never push.
- Migration id **34**. The cloud is deployed before PCs (not part of this plan; the user decides).
- Owner role id `"owner"` — everything, not editable, not deletable, treated as all-permissions even if its row is missing.
- Built-in role ids (fixed, identical in every database): `accountant` "Admin / Accountant", `advisor` "Service Advisor", `cashier` "Cashier", `purchase_manager` "Purchase Manager", `hr_manager` "HR Manager", `admin` "Admin".
- Owner-only, never grantable: managing users and roles (`users.manage`), the activity log (`audit.view`), integrations (`integrations.manage`, new), connecting a PC to the cloud.
- Refusal copy on screens: "You don't have access to this — ask the Owner". Server: HTTP 403 via the existing `forbidden()`.
- Plain words in the UI; no new icons on document screens.
- A user's role change takes effect on their next request (server reads the role every request) and next screen refresh; no sign-out.

## Review Focus
1. **A user whose role no longer exists** (deleted on another PC) signs in or is already signed in → no crash; the server gives no access beyond `/api/me`; the screen shows only Dashboard and "Your role was removed — ask the Owner". Test in Task 4.
2. **Cross-area pickers**: a role with Estimates & job cards = Edit and Customers = No access must still pick a customer/vehicle and a part on a job card. Test in Task 5.
3. **Read-only cloud garage** (licence ended) with a custom role: still blocks every write on screens. Test in Task 9.
4. **Role names**: duplicate name (case-insensitive, trimmed) refused; empty name refused; renaming Owner refused. Test in Task 7.
5. **Costs leak**: a role without "See costs & margins" gets no cost fields from parts, job card, PO or reorder responses, whatever areas it has. Test in Task 5.

---

### Task 1: Record today's access as a baseline

**Files:**
- Modify: `packages/server/src/app.ts` (collect routes)
- Create: `packages/server/test/access-baseline.test.ts`, `packages/server/test/fixtures/access-baseline.json`

**Interfaces:**
- Produces: `app.routeList: string[]` — `"METHOD /url"` for every route registered by `buildApp` (OPTIONS/HEAD skipped), via an `onRoute` hook added right after `Fastify(...)`. Declared with `app.decorate`.
- Produces: the fixture — for each route key, `{ accountant: boolean, advisor: boolean }` = "got 403".

- [ ] **Step 1:** Add the `onRoute` collector and decoration in `buildApp`.
- [ ] **Step 2:** Write `access-baseline.test.ts`: `setUp` a garage, `addUser` an accountant and an advisor, then for every route in `app.routeList` call it with each token (path params replaced by `x`, body `{}`) and record `status === 403`. When `process.env.UPDATE_ACCESS_BASELINE === "1"` write the fixture; otherwise `expect(actual).toEqual(fixture)`.
- [ ] **Step 3:** Generate on today's code: `UPDATE_ACCESS_BASELINE=1 npx vitest run packages/server/test/access-baseline.test.ts`, then run without the variable → PASS.
- [ ] **Step 4:** Commit (`test: record today's route access per role`), including the spec file.

### Task 2: The permission model (shared)

**Files:**
- Create: `packages/shared/src/roles.ts`, `packages/shared/test/roles.test.ts`
- Modify: `packages/shared/src/rules.ts`, `packages/shared/src/index.ts`, `packages/shared/src/schemas.ts`

**Interfaces:**
- `ACTIONS` gains: `customers.view, jobs.view, jobs.edit, invoices.view, invoices.edit, payments.view, inventory.view, purchases.view, payables.view, payroll.view, integrations.manage`. `documents.edit` is **removed** (replaced by `jobs.edit` / `invoices.edit`).
- `export type Access = "none" | "view" | "edit"`
- `export const AREAS: readonly { key: AreaKey; label: string; covers: string; levels: readonly Access[] }[]` with keys and labels exactly: `customers` "Customers & vehicles", `jobs` "Estimates & job cards", `invoices` "Invoices & credit notes", `payments` "Customer payments", `inventory` "Parts & stock", `purchases` "Purchases & suppliers", `payables` "Bills, expenses & bank", `books` "Books & VAT", `payroll` "HR & payroll", `reports` "Reports" (levels none/view), `settings` "Settings" (levels none/edit). `covers` = the spec's "Covers" column in plain words.
- `AREA_ACTIONS: Record<AreaKey, { view: Action[]; edit: Action[] }>`: customers view `customers.view` edit `customers.edit`; jobs `jobs.view`/`jobs.edit`; invoices `invoices.view`/`invoices.edit`; payments `payments.view`/`payments.record`; inventory `inventory.view`/`inventory.edit`; purchases `purchases.view`/`purchases.manage`; payables `payables.view`/`payables.manage`; books `books.view`/`books.post`; payroll `payroll.view`/`payroll.manage`; reports `reports.view`/—; settings —/`settings.manage`. Edit includes view.
- `export const RIGHTS: readonly { key: Right; label: string; needs: AreaKey }[]`: `invoices.issue` "Issue invoices" (invoices), `credit_notes.issue` "Issue credit notes" (invoices), `costs.view` "See costs & margins" (inventory), `credit.override` "Approve over credit limit or an expired promo" (invoices), `payroll.approve` "Approve payroll" (payroll), `books.lock` "Lock books & file VAT" (books), `messages.send` "Send messages (WhatsApp, email)" (customers).
- `export interface RolePermissions { areas: Partial<Record<AreaKey, Access>>; rights: Right[] }`
- `export const rolePermissionsSchema` (zod), `roleInputSchema = { name: string trimmed 1–40, permissions, maxDiscountPct: number 0–100 }`.
- `export function normalizePermissions(p: RolePermissions): RolePermissions` — each ticked right raises its `needs` area to at least `view` (to `edit` for `settings`-level areas that have no view); drops unknown keys.
- `export function actionsFor(roleId: string | null, p: RolePermissions | null): ReadonlySet<Action>` — `"owner"` → every action; `null` permissions → empty set; otherwise areas + rights expanded. Never yields `users.manage`, `audit.view`, `integrations.manage` for non-owner.
- `export const OWNER_ROLE_ID = "owner"`; `export const BUILT_IN_ROLES: readonly { id; name; permissions: RolePermissions; discountFrom: "accountant" | "advisor" | null }[]` — exactly the spec's starter table (admin's `discountFrom` = `"accountant"`, cashier/purchase_manager/hr_manager = `null` → 0).
- `export function docAction(type: DocType, level: "view" | "edit"): Action` — estimate/jobcard → `jobs.*`, invoice/credit_note → `invoices.*`.
- `can` becomes `can(subject: { perms: ReadonlySet<Action> } | null, action: Action): boolean`. `ROLES`, `Role`, `ROLE_LABELS`, `PERMISSIONS` removed. `schemas.ts` user `role` becomes `z.string().min(1).max(60)`.

- [ ] **Step 1: Failing tests** in `roles.test.ts`:
  - `actionsFor("accountant", builtIn("accountant").permissions)` equals today's accountant set with `documents.edit` replaced by `jobs.edit, invoices.edit` plus the views `customers.view, jobs.view, invoices.view, payments.view, inventory.view, purchases.view, payables.view, books.view, payroll.view, reports.view` (copy today's set from `rules.ts` into the test as a literal before deleting it).
  - Same for `advisor`: today's set with `documents.edit` → `jobs.edit, invoices.edit`, plus `customers.view, jobs.view, invoices.view, payments.view, inventory.view`.
  - `actionsFor("owner", null).size === ACTIONS.length`; `actionsFor("x", null).size === 0`.
  - `normalizePermissions({ areas: {}, rights: ["invoices.issue"] }).areas.invoices === "view"`.
  - Non-owner never gets `users.manage`/`audit.view`/`integrations.manage` even if smuggled into `rights`.
- [ ] **Step 2:** Run `npx vitest run packages/shared/test/roles.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Leave other packages broken for now (fixed in Task 4) — do **not** commit a broken typecheck: do Tasks 2 and 4's `can` signature change in one commit if needed.
- [ ] **Step 4:** Run the test → PASS.

### Task 3: Migration 34 and syncing roles

**Files:**
- Modify: `packages/server/src/migrations.ts`, `packages/sync/src/tables.ts`
- Create: `packages/sync/test/roles-migration.test.ts`

**Interfaces:**
- Table `roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, permissions TEXT NOT NULL /* JSON RolePermissions */, max_discount_pct REAL NOT NULL DEFAULT 0, built_in TEXT /* built-in id or NULL */, created_at, updated_at)` + unique index on `lower(trim(name))`.
- Rows: `owner` (permissions `{"areas":{},"rights":[]}`, max 100) and every `BUILT_IN_ROLES` row, `max_discount_pct` from the stored settings `pricing.maxDiscountAccountantPct` / `maxDiscountAdvisorPct` (default 100 when unset; `null` discountFrom → 0). Insert done in a migration `run(db)` step (needs the shared constants), unlogged — `roles` has no capture trigger yet.
- `users` rebuilt without the role CHECK (`foreignKeysOff: ["users", "sessions", …every table referencing users]` as migration 5 does); data copied unchanged; drop `sync_users_*` triggers first.
- `SYNC_TABLES`: `{ name: "roles", key: "id" }` inserted **before** `users`.

- [ ] **Step 1: Failing test** (pattern: `document-dates-migration.test.ts`): a v33 database with capture installed, settings `pricing.maxDiscountAccountantPct = 15`, `maxDiscountAdvisorPct = 5`, users owner/accountant/advisor. After opening at latest: 7 role rows; accountant 15, admin 15, advisor 5, cashier 0; users keep role ids; `localChanges` count unchanged; after `installCapture`, updating a role's name produces a `roles` change; inserting a user with role `cashier` works (no CHECK).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS, plus `npx vitest run packages/sync` → PASS.
- [ ] **Step 5:** Commit (`feat(roles): roles table, migration 34, roles sync before users`).

### Task 4: The signed-in user carries their permissions

**Files:**
- Modify: `packages/server/src/auth.ts`, `packages/server/src/routes/setup.ts` (`/api/me`), every `can(user.role, …)` caller (`customers.ts, documents.ts, inventory.ts, messages.ts, parts.ts, payables.ts, purchases.ts`), every `requireAction(…, "documents.edit")` (use `docAction(type, "edit")`), `packages/server/src/routes/users.ts` (role must exist in `roles`; 400 "That role doesn't exist"), `apps/cloud/src/sync-routes.ts` (unchanged logic, compile only)
- Test: `packages/server/test/auth.test.ts`, `packages/server/test/helpers.ts`

**Interfaces:**
- `SessionUser = { id; name; username; role: string; roleName: string | null; owner: boolean; perms: ReadonlySet<Action>; maxDiscountPct: number }`. `sessionUser` LEFT JOINs `roles`; missing role → `roleName: null`, empty perms, `maxDiscountPct: 0`. Owner → `maxDiscountPct: 100`.
- `requireAction(user, action)` → `if (!can(user, action)) throw forbidden()`.
- `GET /api/me` → `{ user: { id, name, username, role, roleName, owner, permissions: Action[], maxDiscountPct } }`.
- `helpers.addUser(app, token, role: string, username = role)`.

- [ ] **Step 1: Failing tests** in `auth.test.ts`: `/api/me` for an advisor lists `jobs.edit` and not `payments.record`; after the Owner changes that user's role to `cashier` the **same token's** next `/api/me` shows `payments.record`; deleting the role row directly in the db (simulating a sync delete) → `/api/me` returns `roleName: null, permissions: []` and `GET /api/customers` → 403 (Review Focus 1).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement; fix every compile error from Task 2's removals.
- [ ] **Step 4:** `npm run typecheck` clean (desktop may still fail — fixed in Task 9; if so typecheck the server/shared/sync/cloud workspaces); `npx vitest run packages` → PASS; baseline test still PASS.
- [ ] **Step 5:** Commit (with Task 2 if needed) `feat(roles): permissions come from the user's role`.

### Task 5: Every route has an access rule

**Files:**
- Create: `packages/server/src/access.ts`, `packages/server/test/access.test.ts`
- Modify: `packages/server/src/app.ts`, `packages/server/src/routes/settings.ts`, `packages/server/src/routes/integrations.ts`

**Interfaces:**
- `export type Rule = "public" | "signed-in" | "self" | Action | readonly Action[]` — array = any of; `"self"` = the route checks by document type itself (documents routes).
- `export const ROUTE_ACCESS: Record<string, Rule>` keyed `"METHOD /url"` exactly as `app.routeList` prints.
- `export function installAccess(app, db)` — called in `buildApp` before any route: `onRoute` throws `Error("No access rule for <key>")` at registration for a missing key; `preHandler` applies the rule (`public` skips; others call `sessionUser`, 401/403 as usual).
- Mapping rule (spec): a route belongs to the area of the screen that calls it; writes = that area's edit action or the special right; pickers used inside another area's document get an any-of (e.g. `GET /api/customers` → `["customers.view", "jobs.edit", "invoices.edit"]`, part search → `["inventory.view", "jobs.edit", "invoices.edit", "purchases.view"]`). Integrations routes → `integrations.manage`; sync issues, promo codes, templates, numbering → `settings.manage`; users → `users.manage`; activity log → `audit.view`. `/api/me`, `/api/settings` GET, `/api/auth/*`, `/api/health`, setup routes → as today.
- `"self"` document routes check `docAction(type, …)` of the document they touch; converting an estimate or job card into an invoice needs `invoices.edit` (and `jobs.view`); issuing needs `invoices.issue` + `invoices.view`; credit notes need `credit_notes.issue` + `invoices.view`.
- `GET /api/settings` omits `payroll` unless `can(user, "payroll.view") || can(user, "settings.manage")`.

- [ ] **Step 1: Failing tests** in `access.test.ts`, using an Owner-created role via the db (Task 7's API isn't there yet — insert into `roles` directly):
  - "Parts viewer" (inventory view only): `GET /api/parts` 200, `POST /api/parts` 403, `GET /api/customers` 403, `GET /api/books/…` 403.
  - "Job writer" (jobs edit, customers none, no costs): can `GET /api/customers?q=` and create a job card with a part line (Review Focus 2); `GET /api/customers/:id/statement` 403; job card, part detail, reorder and PO responses contain no cost fields (Review Focus 5 — assert the same keys `costs.view` gates today are absent).
  - `buildApp` with a route registered without a rule throws "No access rule".
  - Baseline test (Task 1) still PASS unchanged for accountant and advisor. Any difference: compare with the code at `main` and fix the rule, not the fixture.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement the table for all ~250 routes. **Step 4:** `npx vitest run packages` → PASS.
- [ ] **Step 5:** Commit `feat(roles): one access rule per route, enforced centrally`.

### Task 6: Discounts and approvals follow roles

**Files:**
- Modify: `packages/server/src/routes/documents.ts` (`checkDiscounts`, `ownerApproval` → `approval`, `checkCreditLimit`), `packages/shared/src/settings.ts` (remove the two `maxDiscount*` fields), `apps/desktop/src/renderer/pages/settings/sections/PricingSection.tsx` + `describe.ts` (remove the fields; add one line "Each role's maximum discount is set in Users & roles"), `apps/desktop/src/renderer/components/OwnerApproval.tsx` (wording "Someone allowed to approve: username and password")
- Test: `packages/server/test/discounts.test.ts`, `packages/shared/test/settings.test.ts`, `packages/server/test/numbers-not-wasted.test.ts`

**Interfaces:**
- `function approval(input: ApprovalInput | undefined, allowed: (u: SessionUser) => boolean, refuse: () => HttpError): string` — same throttle; looks up any active user by username, verifies password, builds their `SessionUser` (export a `userById(db, id)` from `auth.ts` sharing `sessionUser`'s query), requires `allowed(u)`; returns their name.
- Discounts: limit = `user.maxDiscountPct`; Owner skips; approver allowed when `u.owner || u.maxDiscountPct >= max(over-line discounts)`. Refusal copy: `A discount over ${limit}% needs approval from someone allowed ${max}%`.
- Credit limit: `can(user, "credit.override")` passes with a warning; approver allowed when `can(u, "credit.override")`. Copy: `${message}. Someone allowed to approve it needs to.`

- [ ] **Step 1: Failing tests** in `discounts.test.ts`: role max set via db; advisor at 5% asks 10% → 403 `discount_approval`; approved by an accountant with 15% → OK and audited with the accountant's name; approved by a user with 8% → 403; over credit limit approved by a custom role with `credit.override` → OK.
- [ ] **Step 2:** FAIL. **Step 3:** Implement; update tests that set `pricing.maxDiscount*` to set the role's `max_discount_pct` instead. **Step 4:** `npx vitest run packages` → PASS.
- [ ] **Step 5:** Commit `feat(roles): discount and credit approvals by role`.

### Task 7: Roles API

**Files:**
- Create: `packages/server/src/routes/roles.ts`, `packages/server/test/roles.test.ts`
- Modify: `packages/server/src/app.ts`, `packages/server/src/audit.ts` (`role.create`, `role.update`, `role.delete`), `packages/server/src/access.ts`, `apps/desktop/src/renderer/pages/settings/describe.ts` (describe the three)

**Interfaces (all `users.manage`):**
- `GET /api/roles` → `{ roles: { id, name, permissions, maxDiscountPct, builtIn: string | null, owner: boolean, userCount: number }[] }` — Owner first, then by name.
- `POST /api/roles` body `roleInputSchema` → `{ role }`; id `randomUUID()`; permissions normalised.
- `PATCH /api/roles/:id` partial `roleInputSchema` → `{ role }`; `owner` → 409 "The Owner role can't be changed".
- `DELETE /api/roles/:id` → `owner` 409; held by any user (active or not) → 409 `role_in_use` "N users have this role — give them another role first".
- Name clash (trimmed, case-insensitive) → 409 "A role with that name already exists".

- [ ] **Step 1: Failing tests:** create/list/edit/delete; owner refusals; in-use delete refused; duplicate and empty names refused (Review Focus 4); an accountant gets 403 on every roles route; audit rows written; a user given the new role can do what it allows on their next request.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS. **Step 5:** Commit `feat(roles): roles API`.

### Task 8: A user left without a role is flagged after sync

**Files:**
- Modify: `packages/sync/src/apply.ts` (`IssueKind` + `"role_missing"`; after `applyAtCloud`/`applyAtPc` applied any `roles` or `users` entry, add one issue per active user whose `role` matches no `roles.id` and isn't `owner`), the sync issues screen's description map for the new kind (`apps/desktop/src/renderer/…` where kinds are labelled)
- Test: `packages/sync/test/roles-sync.test.ts`

**Interfaces:** issue `{ kind: "role_missing", table: "users", rowId: userId, message: "<name> has no role (it was deleted on another PC). They can't use the app until the Owner gives them a role." }`, id deterministic per user + role so it is stored once.

- [ ] **Step 1: Failing test:** PC A deletes role R offline while PC B assigns R to user U; after both sync via the cloud: U's row points at R, R is gone, exactly one `role_missing` issue exists at the cloud and reaches both PCs; U's `/api/me` has no permissions.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `npx vitest run packages/sync` PASS. **Step 5:** Commit.

### Task 9: Screens follow the user's permissions

**Files:**
- Modify: `apps/desktop/src/renderer/lib/auth.tsx`, `lib/permissions.ts`, `lib/types.ts` (`User` gains `roleName, owner, permissions, maxDiscountPct`; `role: string`), `components/nav.ts`, `App.tsx`, `components/Layout.tsx` (shows `roleName ?? "No role"`), `pages/settings/tiles.ts` (Users & roles tile `users.manage`; Activity log `audit.view`; Integrations `integrations.manage`), every renderer use of `documents.edit` (→ `docAction(type, …)`), dashboard figures behind `reports.view`
- Create: `apps/desktop/src/renderer/pages/NoAccessPage.tsx`
- Test: `apps/desktop/test/nav.test.ts`, `apps/desktop/test/permissions.test.ts` (new)

**Interfaces:**
- `visible(perms: ReadonlySet<Action>, action)`, `allowed(perms, action, readOnly)`; `useAuth().can/canSee` unchanged signatures.
- Menu gates: Estimates, Job Cards → `jobs.view`; Invoices, Credit Notes → `invoices.view`; Customers, Vehicles → `customers.view`; Receipts → `payments.view`; Bills, Expenses, Bank & cash → `payables.view`; Returns & claims → `payables.view`; Books, VAT return, Fixed assets → `books.view`; Employees, Payroll → `payroll.view`; Parts → `inventory.view`; Purchases, Reorder, Suppliers → `purchases.view`; Aging, Promo codes → `reports.view`; Payables aging → `payables.view`; Stock reports → `costs.view` (as today); Settings → `settings.manage`; Integrations → `integrations.manage`.
- Every `<Route>` in `App.tsx` uses the same action; a path the user can't open renders `NoAccessPage` ("You don't have access to this — ask the Owner") instead of the not-found route. A user with `roleName === null` sees only Dashboard plus "Your role was removed — ask the Owner".

- [ ] **Step 1: Failing tests:** `nav.test.ts` — accountant/advisor menus from `actionsFor(builtIn…)` equal today's menus (write today's two menus as literals first); a Cashier sees Dashboard, Estimates, Job Cards, Invoices, Customers, Vehicles, Receipts, Credit Notes only. `permissions.test.ts` — `allowed(perms with payments.record, "payments.record", true) === false` (Review Focus 3).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `npm run typecheck` clean; `npx vitest run` PASS. **Step 5:** Commit `feat(roles): screens follow the role`.

### Task 10: Users & roles screen

**Files:**
- Modify: `apps/desktop/src/renderer/pages/UsersPage.tsx` (tabs Users | Roles; Role select from `GET /api/roles`; help line under the select = the role's areas summary)
- Create: `apps/desktop/src/renderer/pages/roles/RolesTab.tsx`, `pages/roles/RoleEditor.tsx`, `apps/desktop/test/roles.spec.ts`, `playwright.roles.config.ts`; root `package.json` script `e2e:roles`
- Modify: `apps/desktop/src/renderer/help/guides.ts` (a "## Roles" section in the Users guide)

**Interfaces:**
- Roles tab: table Name · Users · (Edit / Copy / Delete). Owner row shows "Everything — can't be changed", no buttons. Delete disabled with tooltip when `userCount > 0`. New role and Copy open `RoleEditor` (Copy prefills "Copy of <name>").
- `RoleEditor`: Name; a grid row per `AREAS` entry with radio buttons for that area's `levels` labelled "No access / View / Edit", `covers` as the hint under the label; ticks for `RIGHTS`; "Maximum discount (%)". Ticking a right raises its area as `normalizePermissions` does (visible immediately). Save → POST/PATCH; server errors shown as toasts.

- [ ] **Step 1: Failing e2e** `roles.spec.ts`: Owner opens Settings → Users & roles → Roles; creates "Front desk" (Customers View, Customer payments Edit, Issue invoices); adds user "maya" with it; signs in as maya: menu shows Customers, Vehicles, Receipts, Invoices, Credit Notes and not Books or Settings; `/books` shows "You don't have access to this — ask the Owner"; Owner deleting "Front desk" is blocked while maya holds it; screenshots of the Roles list and the editor.
- [ ] **Step 2:** `npm run e2e:roles` → FAIL. **Step 3:** Implement. **Step 4:** PASS; look at the screenshots. **Step 5:** Commit `feat(roles): Users & roles screen with the role editor`.

### Task 11: Whole-branch verification

- [ ] `npm run typecheck`; `npx vitest run`; `npm run build --workspaces --if-present` — all clean.
- [ ] Every `e2e:*` suite under `caffeinate -ims` — all pass (fix specs that relied on removed labels such as the Pricing discount fields).
- [ ] Launch the dev app, sign in as the Owner, create a role, check the menu as that user.
- [ ] Report to the user. Merging into `main` and the cloud deploy (migration 34: cloud before PCs) wait for their go-ahead.
