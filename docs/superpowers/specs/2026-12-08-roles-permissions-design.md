# Roles and permissions the Owner sets (2026-12-08)

## Why
Garages are organised differently: one has service advisors, technicians, an accountant, a cashier, a purchase manager,
an HR manager and an admin; another has one person doing three of those jobs. Today the app has three fixed roles
(Owner, Admin / Accountant, Service Advisor) written into the code, so a garage can't match the app to its people. The
user wants **the Owner to create the garage's own roles and give each one access that fits the job** (user's words:
"I want the owner to create new rolls and software access based on their job profile").

Technicians (assigned job cards only, no prices, ticking tasks; the advisor running the job clock with pause/resume
and downtime reasons) are a **separate, later project** that builds on this one. This design only leaves room for it.

## Goals
- The Owner creates, edits, copies and deletes roles: a name, an access level per area of the app, a few special
  rights, and a maximum discount.
- Every user has one role. What a user can see and do follows their role, in the menu **and on the server** (a hidden
  menu item is not protection).
- Ready-made roles to start from, so a garage doesn't begin with a blank page.
- Nobody loses or gains access on upgrade: existing Owner, Admin / Accountant and Service Advisor users keep exactly
  what they can do today.

## Non-goals
- Technician features (assignment, "my jobs", ticking tasks, job clock) — next project.
- Per-user exceptions on top of a role; per-branch roles; time-of-day access.
- Field-level rules beyond "see costs & margins" (e.g. hiding selling prices) — comes with technicians.

## Anti-goals (a failure even if it "works")
- The Owner locks themselves (or the garage) out: there must always be at least one active Owner, and the Owner role
  can't be edited or deleted.
- Costs, margins, vendors or payroll figures still reachable through the API by a role that can't see them.
- An offline PC letting someone do what their role no longer allows for longer than until it next syncs.
- A role editor so detailed that garage owners give everyone everything.

## Constraints
- Works offline on PCs and in the cloud; roles must sync like users (field-level merge, cloud referees).
- Both the server and the screens enforce permissions (the server is the authority).
- Existing data, sync and the PC's "update app" gate: this is a migration (34); cloud before PCs.
- Brand / UI rules from earlier rounds hold (plain words, no icons on the document screen).

## Approaches considered
1. **Areas × access level (No access / View / Edit) + special rights — chosen.** ~12 rows plus ~7 ticks; owners can read
   it at a glance; maps cleanly onto the 20 actions the code already checks.
2. One checkbox per action (~60 boxes). Most flexible, but too much for a garage owner and easy to get wrong.
3. Keep the three roles and add per-user extras. Quick, but doesn't give garages the job titles they think in.
The user handed the how to the builder ("build the roll parts"); approach 1 is the builder's pick.

## The permission model
**Areas** (each No access / View / Edit; Edit includes View):

| Area | Covers (screens and their APIs) | Today's action it replaces |
|---|---|---|
| Customers & vehicles | Customers, Vehicles, contacts | customers.edit |
| Estimates & job cards | Estimates, Job Cards, signing links, job steps, parts requests from a job | documents.edit (for these types) |
| Invoices & credit notes | Invoices (drafts), Credit Notes list | documents.edit (invoices) |
| Customer payments | Receipts, Record/Receive payment, statements, ageing | payments.record |
| Parts & stock | Parts, stock counts/adjustments, stock reports | inventory.edit |
| Purchases & suppliers | Purchase orders, Reorder, Suppliers, Returns & claims | purchases.manage |
| Bills, expenses & bank | Bills, Expenses, Bank & cash, supplier payments, payables ageing | payables.manage |
| Books & VAT | Books, journals, VAT return, Fixed assets | books.view (View), books.post (Edit) |
| HR & payroll | Employees, Payroll, settlements | payroll.manage |
| Reports | Reports menu, dashboard money figures | reports.view |
| Settings | Settings (not Users & roles) | settings.manage (Edit) |

**Special rights** (yes/no): Issue invoices · Issue credit notes · See costs & margins (also vendors' prices) ·
Approve over credit limit / expired promo (was credit.override; used by the owner-approval box) · Approve payroll ·
Lock books & file VAT · Send messages (WhatsApp/email).
**Maximum discount %** per role replaces Settings → Pricing's two limits (Accountant, Advisor); each role's starting
value is taken from those settings.

**Users & roles** (managing users and roles) and **connecting a PC to the cloud** stay **Owner only** — not grantable.
The activity log (audit.view) stays Owner only.

**View vs Edit is new on the server.** Today most read routes only require a signed-in user. Every list/detail route
gets the area's View check; every write keeps or gets the Edit check (or the special right). Cross-area reads the
screens need (e.g. a job card shows the customer's name; an invoice shows the vehicle) stay allowed as part of the
document's own area — a role with Invoices View but Customers No access still sees the customer on the invoice, but
can't open the Customers list. The builder maps each route; the rule is "the area of the screen that calls it".

## Roles
- Stored in a synced `roles` table: id, name, permissions (areas + rights), max discount %, built-in key, updated_at.
  Users get `role_id`. The `users.role` CHECK of three names goes (users table rebuilt).
- **Owner**: fixed id, everything, not editable or deletable; at least one active Owner always (existing rule kept).
- **Built-in, editable starters** (fixed ids so every database creates the same rows; the Owner can edit or delete them
  unless users hold them):

| Role | Customers | Est./Jobs | Invoices | Payments | Parts | Purchases | Bills/bank | Books | HR | Reports | Settings | Rights |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Admin / Accountant (= today's accountant) | Edit | Edit | Edit | Edit | Edit | Edit | Edit | Edit | Edit | View | — | issue invoices, credit notes, costs, send messages |
| Service Advisor (= today's advisor) | Edit | Edit | Edit | View | View | — | — | — | — | — | — | issue invoices, send messages |
| Cashier | View | View | View | Edit | — | — | — | — | — | — | — | issue invoices |
| Purchase Manager | — | View | — | — | Edit | Edit | View | — | — | View | — | costs |
| HR Manager | — | — | — | — | — | — | — | — | Edit | — | — | — |
| Admin | Edit | Edit | Edit | Edit | Edit | Edit | View | View | — | View | Edit | issue invoices, credit notes, costs, send messages |

  The first two rows must equal today's access exactly, **including what those roles can see today without a check**
  (e.g. advisors today see Invoices, Receipts, Credit Notes and Parts; those become explicit View). The builder confirms
  each against the current code and adjusts the table, not the behaviour.
- Existing users: owner → Owner, accountant → Admin / Accountant, advisor → Service Advisor.

## Screens
- **Settings → Users & roles** becomes two tabs: **Users** (as today; the Role box lists the garage's roles) and
  **Roles** (list with how many users hold each; New role, Copy, Edit, Delete — delete only when nobody holds it).
- **Role editor**: name, the areas grid (No access / View / Edit radio per row), the special rights as ticks, max
  discount %. A short line under each area says what it covers.
- The sidebar, dashboard tiles and buttons follow the signed-in user's permissions; a screen opened by URL without
  access shows "You don't have access to this — ask the Owner".
- A signed-in user's changed role applies on their next request (server) and next screen refresh (menu); no sign-out.

## Sync and offline
- `roles` syncs (before users). Deterministic ids for built-ins. Two PCs editing the same role offline: the usual
  field-level merge; permissions are one field, so the later edit wins (sync issue shown, as for other conflicts).
- A PC checks permissions against its own copy of roles; a change reaches it on the next sync.

## Owner approval box
Today it asks for an Owner's username and password. It now accepts any active user whose role has the right being
approved (over credit limit / discount above the asker's maximum / expired promo), and records who approved, as now.

## Calls settled after the builder check (*call* = builder's, for the user to check)
- *call* **Discounts.** Each role has a max discount %. Starting values: Admin / Accountant and Admin = today's
  `maxDiscountAccountantPct`; Service Advisor = `maxDiscountAdvisorPct`; Cashier, Purchase Manager, HR Manager and any
  new role = 0. Settings → Pricing's two fields are removed (their values move into the roles in migration 34).
  A discount above the asker's max can be approved by the Owner or by any active user whose **own** max covers it.
- *call* **Special rights work on their own** but need at least View of their area: a Cashier (Invoices View +
  Issue invoices) can issue a draft someone else made but can't change its lines. Send messages needs View of the
  document or customer being messaged; See costs only adds figures to screens the role can already open. The role
  editor raises the area to View when a right is ticked.
- *call* **Settings area** covers the Settings screens, promo codes, message templates, numbering and sync issues.
  **Integrations (connect/disconnect), Users & roles, the activity log and connecting a PC to the cloud stay Owner
  only.** `GET /api/settings` stays readable by any signed-in user for what documents, printing and VAT need; payroll
  and integration sections are left out of it for roles without HR / Settings access.
- *call* **Offline deletes.** A user whose role is missing (deleted on another PC) gets no access until the Owner
  gives them a role, and a sync issue is raised; the Owner always keeps access. A built-in role the Owner deleted is
  not re-created by later updates. Deleting a role is refused while the PC knows of a user holding it.
- *call* Converting a job card to an invoice needs Invoices Edit; cross-area reads follow the rule above.

## Left to the builder
- Exact route-by-route mapping to areas (rule above), and the list of dashboard figures hidden without Reports.
- How permissions are stored inside the role (JSON vs columns) and how `can()` takes a user (role id → permission set,
  cached per request).
- Whether old role names (`owner`/`accountant`/`advisor`) remain anywhere for messages or printouts.
- Tests: the starter Admin/Accountant and Service Advisor reproduce today's access (a table-driven test over every
  route is ideal), View-only roles get 403 on writes, No-access roles get 403 on reads, the Owner can't be locked out.
