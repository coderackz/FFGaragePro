import type { FastifyInstance, FastifyRequest, HTTPMethods, preHandlerAsyncHookHandler, RouteOptions } from "fastify";
import type { Action } from "@ffgp/shared";
import { requireAnyAction, sessionUser } from "./auth";
import type { Db } from "./db";

/**
 * Who may call a route:
 * - `"public"`: nobody needs to be signed in (setup, sign-in, pairing, the client's signing page, webhooks…).
 * - `"signed-in"`: any user whose role exists.
 * - `"self"`: the route checks for itself — the documents routes by the type of the document they touch
 *   (`docAction`), `/api/me` and `GET /api/settings` letting in a user whose role was removed. The hook only makes
 *   sure someone is signed in.
 * - an action, or a list of actions of which the user needs any one.
 */
export type Rule = "public" | "signed-in" | "self" | Action | readonly Action[];

/** The documents a job card or an invoice is built on: their own area, or the screens that pick them. */
const CUSTOMER_PICKER: readonly Action[] = ["customers.view", "jobs.edit", "invoices.edit", "books.post"];
const PART_PICKER: readonly Action[] = ["inventory.view", "jobs.edit", "invoices.edit", "purchases.view"];
const MESSAGE_LOG: readonly Action[] = ["messages.send", "customers.view", "jobs.view", "invoices.view", "payments.view", "purchases.view", "payroll.view", "settings.manage"];
/** Connecting other PCs to this one: the Owner's alone, like users (a paired PC is a way in). */
const OWNER_PCS: Action = "users.manage";

/**
 * Every route the garage server has, keyed exactly as `app.routeList` prints it ("METHOD /url"). A route missing here
 * stops the app from starting (see `installAccess`). The rule is the area of the screen that calls the route: reads
 * need the area's View, writes its Edit (or the special right); pickers used inside another area's document list the
 * other areas too. Routes keep their own checks as well; those agree with this table.
 */
export const ROUTE_ACCESS: Record<string, Rule> = {
  // ── Public: no session (as today) ───────────────────────────────────────────────────────────────────────────────
  "GET /api/health": "public",
  "GET /api/setup/status": "public",
  "POST /api/setup": "public",
  "POST /api/auth/login": "public",
  "POST /api/auth/logout": "public",
  "POST /api/pair": "public",
  "GET /api/public/sign/:token": "public",
  "POST /api/public/sign/:token": "public",
  "GET /api/integrations/whatsapp/webhook": "public",
  "POST /api/integrations/whatsapp/webhook": "public",
  "GET /api/integrations/zoho/callback": "public",
  "GET /api/integrations/quickbooks/callback": "public",

  // ── Signed in, the route decides (a user without a role still learns that) ───────────────────────────────────────
  "GET /api/me": "self",
  "GET /api/settings": "self",

  // ── Users, activity log, other PCs, integrations: the Owner only ─────────────────────────────────────────────────
  "GET /api/users": "users.manage",
  "POST /api/users": "users.manage",
  "PATCH /api/users/:id": "users.manage",
  "GET /api/roles": "users.manage",
  "POST /api/roles": "users.manage",
  "PATCH /api/roles/:id": "users.manage",
  "DELETE /api/roles/:id": "users.manage",
  "GET /api/audit": "audit.view",
  // Attachments and an item's history: the route checks the item's own area (Purchases & suppliers, or the books).
  "GET /api/attachments": "signed-in",
  "GET /api/attachments/:id": "signed-in",
  "POST /api/attachments": "signed-in",
  "DELETE /api/attachments/:id": "signed-in",
  "GET /api/history/:entity/:id": "signed-in",
  "GET /api/network": OWNER_PCS,
  "PUT /api/network/sharing": OWNER_PCS,
  "POST /api/network/pairing-code": OWNER_PCS,
  "DELETE /api/network/devices/:id": OWNER_PCS,
  "GET /api/integrations": "integrations.manage",
  // What's connected (no secrets): the send dialog picks WhatsApp or email from it.
  "GET /api/integrations/status": ["messages.send", "integrations.manage"],
  "POST /api/integrations/:provider/disconnect": "integrations.manage",
  "POST /api/integrations/:provider/retry": "integrations.manage",
  "GET /api/integrations/whatsapp": "integrations.manage",
  "POST /api/integrations/whatsapp/connect": "integrations.manage",
  "POST /api/integrations/whatsapp/test": "integrations.manage",
  "POST /api/integrations/zoho/connect": "integrations.manage",
  "GET /api/integrations/zoho/options": "integrations.manage",
  "PUT /api/integrations/zoho/mapping": "integrations.manage",
  "POST /api/integrations/zoho/push": "integrations.manage",
  "POST /api/integrations/quickbooks/connect": "integrations.manage",
  "GET /api/integrations/quickbooks/options": "integrations.manage",
  "PUT /api/integrations/quickbooks/mapping": "integrations.manage",
  "POST /api/integrations/quickbooks/push": "integrations.manage",

  // ── Settings (promo codes, templates, numbering, sync issues) ────────────────────────────────────────────────────
  "PATCH /api/settings": "settings.manage",
  "PUT /api/settings/:section": "settings.manage",
  "PUT /api/settings/messages/password": "settings.manage",
  "GET /api/settings/overview": "settings.manage",
  "GET /api/sync-issues": "settings.manage",
  "POST /api/sync-issues/:id/dismiss": "settings.manage",
  // Documents take promo codes; the list itself is Settings → Promo codes.
  "GET /api/promo-codes": ["settings.manage", "jobs.edit", "invoices.edit"],
  "POST /api/promo-codes": "settings.manage",
  "PATCH /api/promo-codes/:id": "settings.manage",
  // The send dialog picks a template (archived ones are Settings only, checked by the route).
  "GET /api/message-templates": ["settings.manage", "messages.send"],
  "POST /api/message-templates": "settings.manage",
  "PATCH /api/message-templates/:id": "settings.manage",
  "POST /api/message-templates/:id/archive": "settings.manage",
  "POST /api/messages/test": "settings.manage",
  "POST /api/vehicle-names/rename": "settings.manage",
  "POST /api/part-categories": "settings.manage",
  "PATCH /api/part-categories/:id": "settings.manage",
  "POST /api/inventory/levels": "settings.manage",

  // ── Customers & vehicles ─────────────────────────────────────────────────────────────────────────────────────────
  "GET /api/customers": CUSTOMER_PICKER,
  // A document shows its customer (and their vehicles): readable from the document's own area.
  "GET /api/customers/:id": ["customers.view", "jobs.view", "invoices.view"],
  "POST /api/customers": "customers.edit",
  "PATCH /api/customers/:id": "customers.edit",
  "POST /api/customers/:id/archive": "customers.edit",
  "POST /api/customers/:id/restore": "customers.edit",
  "DELETE /api/customers/:id": "customers.edit",
  "POST /api/vehicles/:id/archive": "customers.edit",
  "POST /api/vehicles/:id/restore": "customers.edit",
  "DELETE /api/vehicles/:id": "customers.edit",
  "GET /api/customers/:id/contacts": "customers.view",
  "POST /api/customers/:id/contacts": "customers.edit",
  "PATCH /api/contacts/:id": "customers.edit",
  "DELETE /api/contacts/:id": "customers.edit",
  "GET /api/vehicles": "customers.view",
  "GET /api/vehicles/:id": "customers.view",
  "POST /api/vehicles": "customers.edit",
  "PATCH /api/vehicles/:id": "customers.edit",
  // The Mulkiya photos also go to vendors asked to price a job's parts.
  "GET /api/vehicles/:id/files/:kind": ["customers.view", "purchases.view"],
  "PUT /api/vehicles/:id/files/:kind": "customers.edit",
  "DELETE /api/vehicles/:id/files/:kind": "customers.edit",
  // Make and model suggestions: the vehicle form, parts' fitments, Settings' rename.
  "GET /api/vehicle-names": ["customers.view", "inventory.view", "settings.manage"],

  // ── Estimates, job cards, invoices, credit notes: checked per document type by the route ──────────────────────────
  "GET /api/documents": "self",
  "GET /api/documents/:id": "self",
  "GET /api/documents/:id/versions/:revision": "self",
  "POST /api/documents": "self",
  "PATCH /api/documents/:id": "self",
  "PUT /api/documents/:id/lines": "self",
  "POST /api/documents/:id/estimate": "self",
  "POST /api/documents/:id/revise": "self",
  "POST /api/documents/:id/signing-link": "self",
  "POST /api/documents/:id/signing-link/void": "self",
  "POST /api/documents/:id/step": "self",
  "POST /api/documents/:id/approve": "self",
  "POST /api/documents/:id/convert": "self",
  "POST /api/documents/:id/prints": "self",
  "POST /api/documents/:id/promo": "self",
  "DELETE /api/documents/:id/promo": "self",
  "PUT /api/documents/:id/discount": "self",
  "DELETE /api/documents/:id/discount": "self",
  "GET /api/documents/:id/cancel-check": "self",
  "POST /api/documents/:id/cancel": "self",
  // Re-issue a cancelled invoice again as a corrected draft (its earlier one was cancelled): making an invoice.
  "POST /api/documents/:id/reissue": "invoices.edit",
  // Issuing and crediting are rights; each brings Invoices View with it.
  "POST /api/documents/:id/issue": "invoices.issue",
  "POST /api/documents/:id/credit-notes": "credit_notes.issue",
  "POST /api/documents/:id/payments": "payments.record",
  // "Request part(s)" on a job card.
  "POST /api/purchase-requests": "jobs.edit",
  "POST /api/purchase-requests/all": "jobs.edit",

  // ── Customer payments ────────────────────────────────────────────────────────────────────────────────────────────
  "GET /api/receipts": "payments.view",
  // An invoice shows the receipts that paid it.
  "GET /api/receipts/:id": ["payments.view", "invoices.view"],
  "POST /api/receipts": "payments.record",
  "POST /api/receipts/:id/allocations": "payments.record",
  "GET /api/customers/:id/statement": "payments.view",
  "GET /api/messages/statements-due": "payments.view",

  // ── Messages: the log shows on documents, customers, orders and payslips (the route hides what isn't yours) ──────
  "GET /api/messages": MESSAGE_LOG,
  "GET /api/messages/:id": MESSAGE_LOG,
  "POST /api/messages": "messages.send",
  "POST /api/messages/:id/retry": "messages.send",

  // ── Parts & stock ────────────────────────────────────────────────────────────────────────────────────────────────
  "GET /api/parts": PART_PICKER,
  "GET /api/parts/:id": PART_PICKER,
  "GET /api/parts/:id/units": PART_PICKER,
  "GET /api/stock-units": ["inventory.view", "purchases.view"],
  "POST /api/parts": "inventory.edit",
  "PATCH /api/parts/:id": "inventory.edit",
  "POST /api/parts/:id/adjustments": "inventory.edit",
  "POST /api/parts/:id/supersede": "inventory.edit",
  "POST /api/parts/:id/fitments/from-vehicle": "inventory.edit",
  "POST /api/parts/import": "inventory.edit",
  "GET /api/part-categories": ["inventory.view", "purchases.view", "settings.manage"],
  // Stock reports carry values.
  "GET /api/reports/inventory/abc": "costs.view",
  "GET /api/reports/inventory/movers": "costs.view",
  "GET /api/reports/inventory/dead": "costs.view",
  "GET /api/reports/inventory/valuation": "costs.view",
  "GET /api/reports/inventory/aging": "costs.view",

  // ── Purchases & suppliers (Reorder included) ─────────────────────────────────────────────────────────────────────
  // Min/max levels: Reorder's levels tab (and those who edit parts, as today).
  "GET /api/inventory/levels": ["inventory.edit", "purchases.view"],
  "GET /api/inventory/suggested-orders": "purchases.view",
  "POST /api/inventory/suggested-orders": "purchases.manage",
  "GET /api/suppliers": ["purchases.view", "payables.view"],
  "GET /api/suppliers/:id": ["purchases.view", "payables.view"],
  "POST /api/suppliers": "purchases.manage",
  "PATCH /api/suppliers/:id": "purchases.manage",
  "GET /api/purchase-orders": "purchases.view",
  "GET /api/purchase-orders/:id": "purchases.view",
  "POST /api/purchase-orders": "purchases.manage",
  "PATCH /api/purchase-orders/:id": "purchases.manage",
  "POST /api/purchase-orders/:id/receive": "purchases.manage",
  "POST /api/purchase-orders/:id/messages": "purchases.manage",
  "POST /api/purchase-orders/:id/quotes": "purchases.manage",
  "PUT /api/purchase-orders/:id/quote-prices": "purchases.manage",
  "POST /api/purchase-orders/:id/order": "purchases.manage",
  "POST /api/purchase-orders/:id/lines/:lineId/request-again": "purchases.manage",
  "POST /api/purchase-orders/:id/lines/:lineId/link": "purchases.manage",
  "GET /api/parts-requests": "purchases.view",
  "GET /api/used-parts-to-buy": "purchases.view",
  "POST /api/used-purchases": "purchases.manage",
  // Returns & claims: parts and cores sent back, cores written off, warranty claims.
  "GET /api/supplier-returns": "purchases.view",
  "GET /api/supplier-returns/:id": "purchases.view",
  "POST /api/supplier-returns": "purchases.manage",
  "GET /api/cores": "purchases.view",
  "POST /api/cores/write-offs": "purchases.manage",
  "GET /api/warranty-claims": "purchases.view",
  "GET /api/warranty-claims/:id": "purchases.view",
  "POST /api/warranty-claims": "purchases.manage",
  "POST /api/warranty-claims/:id/resolve": "purchases.manage",

  // ── Bills, expenses & bank ───────────────────────────
  "GET /api/suppliers/:id/open-items": "payables.view",
  "GET /api/suppliers/:id/statement": "payables.view",
  "GET /api/reports/payables-aging": "payables.view",
  "GET /api/bills": "payables.view",
  "GET /api/bills/:id": "payables.view",
  "POST /api/bills": "payables.manage",
  "POST /api/bills/:id/cancel": "payables.manage",
  "PUT /api/bills/:id": "payables.manage",
  "POST /api/bills/:id/clone": "payables.manage",
  "POST /api/bills/:id/void": "payables.manage",
  "DELETE /api/bills/:id": "payables.manage",
  "POST /api/bills/bulk": "payables.manage",
  "GET /api/supplier-payments": "payables.view",
  "POST /api/supplier-payments": "payables.manage",
  "GET /api/supplier-payments/:id": "payables.view",
  "PUT /api/supplier-payments/:id": "payables.manage",
  "PUT /api/supplier-payments/:id/allocations": "payables.manage",
  "DELETE /api/supplier-payments/:id": "payables.manage",
  "POST /api/supplier-payments/:id/allocations": "payables.manage",
  "GET /api/expenses": "payables.view",
  "GET /api/expenses/:id/photo": "payables.view",
  "POST /api/expenses": "payables.manage",
  "GET /api/expenses/:id": "payables.view",
  "PUT /api/expenses/:id": "payables.manage",
  "POST /api/expenses/:id/clone": "payables.manage",
  "DELETE /api/expenses/:id": "payables.manage",
  "POST /api/expenses/bulk": "payables.manage",
  "POST /api/transfers": "payables.manage",
  "GET /api/cheques/in-hand": "payables.view",
  "POST /api/cheques/deposits": "payables.manage",
  "GET /api/cheques/issued": "payables.view",
  "POST /api/cheques/clearances": "payables.manage",
  // Paying from an account: bills and expenses, fixed assets, salaries, advances and settlements.
  "GET /api/money-accounts": ["payables.view", "books.view", "payroll.manage"],
  "PUT /api/money-accounts/:id/mapping": "payables.manage",
  "POST /api/money-accounts/:id/imports": "payables.manage",
  "GET /api/money-accounts/:id/reconcile": "payables.view",
  "POST /api/bank-lines/:id/match": "payables.manage",
  "POST /api/bank-lines/:id/unmatch": "payables.manage",
  "POST /api/bank-lines/:id/expense": "payables.manage",

  // ── Books & VAT, fixed assets ────────────────────────────────────────────────────────────────────────────────────
  // The chart of accounts: the books, and the account pickers on bills, expenses and reconciling.
  "GET /api/books/accounts": ["books.view", "payables.view"],
  "POST /api/books/accounts": "books.post",
  "PATCH /api/books/accounts/:id": "books.post",
  "GET /api/books/drafts": "books.view",
  "POST /api/books/drafts": "books.post",
  "PATCH /api/books/drafts/:id": "books.post",
  "DELETE /api/books/drafts/:id": "books.post",
  "GET /api/manual-journals": "books.view",
  "GET /api/manual-journals/:id": "books.view",
  "POST /api/manual-journals": "books.post",
  "PUT /api/manual-journals/:id": "books.post",
  "DELETE /api/manual-journals/:id": "books.post",
  "POST /api/manual-journals/:id/clone": "books.post",
  "POST /api/manual-journals/:id/reverse": "books.post",
  "POST /api/manual-journals/bulk": "books.post",
  "POST /api/books/drafts/:id/post": "books.post",
  "POST /api/books/journals/:id/reverse": "books.post",
  "GET /api/books/opening/proposal": "books.view",
  "POST /api/books/year-end": "books.lock",
  "GET /api/books/trial-balance": "books.view",
  "GET /api/books/profit-loss": "books.view",
  "GET /api/books/balance-sheet": "books.view",
  "GET /api/books/ledger": "books.view",
  "GET /api/books/journals": "books.view",
  "GET /api/books/journals/:id": "books.view",
  "GET /api/books/health": "books.view",
  "POST /api/books/revalue-stock": "books.post",
  "GET /api/vat/periods": "books.view",
  "GET /api/vat/return": "books.view",
  "POST /api/vat/returns": "books.lock",
  "GET /api/assets": "books.view",
  "GET /api/assets/:id": "books.view",
  "POST /api/assets": "books.post",
  "PATCH /api/assets/:id": "books.post",
  "POST /api/assets/:id/dispose": "books.post",

  // ── HR & payroll ─────────────────────────────────────────────────────────────────────────────────────────────────
  "GET /api/employees": "payroll.view",
  "POST /api/employees": "payroll.manage",
  "GET /api/employees/:id": "payroll.view",
  "PATCH /api/employees/:id": "payroll.manage",
  "POST /api/employees/:id/leave": "payroll.manage",
  "POST /api/employees/:id/advances": "payroll.manage",
  "POST /api/employees/:id/leave/:leaveId/cancel": "payroll.manage",
  "POST /api/employees/:id/advances/:advanceId/cancel": "payroll.manage",
  "GET /api/payroll/runs": "payroll.view",
  "POST /api/payroll/runs": "payroll.manage",
  "GET /api/payroll/runs/:id": "payroll.view",
  "PATCH /api/payroll/runs/:id/lines/:employeeId": "payroll.manage",
  "POST /api/payroll/runs/:id/refresh": "payroll.manage",
  "POST /api/payroll/runs/:id/approve": "payroll.approve",
  "GET /api/payroll/runs/:id/wps": "payroll.view",
  "POST /api/payroll/runs/:id/wps-paid": "payroll.manage",
  "POST /api/payroll/runs/:id/bonus-paid": "payroll.manage",
  "GET /api/payroll/runs/:id/bonus-voucher": "payroll.view",
  "GET /api/payroll/runs/:id/payslips": "payroll.view",
  "GET /api/payroll/runs/:id/messages": "payroll.view",
  "POST /api/employees/:id/settlement": "payroll.manage",
  "GET /api/employees/:id/settlement": "payroll.view",
  "PATCH /api/settlements/:id": "payroll.manage",
  "POST /api/settlements/:id/approve": "payroll.approve",
  "POST /api/settlements/:id/paid": "payroll.manage",
  "GET /api/payroll/expiring": "payroll.view",

  // ── Reports ──────────────────────────────────────────────────────────────────────────────────────────────────────
  "GET /api/reports/aging": "reports.view",
  "GET /api/reports/promo-codes": "reports.view",
};

/** The rule for a route as Fastify registers it; HEAD answers as its GET, a CORS preflight carries no session. */
function ruleFor(method: string, url: string): Rule {
  if (method === "OPTIONS") return "public";
  const key = `${method === "HEAD" ? "GET" : method} ${url}`;
  const rule = Object.hasOwn(ROUTE_ACCESS, key) ? ROUTE_ACCESS[key] : undefined;
  if (rule === undefined) throw new Error(`No access rule for ${key}`);
  return rule;
}

function check(db: Db, req: FastifyRequest, rule: Rule): void {
  if (rule === "public") return;
  // The route checks for itself (and refuses a user without a role unless it lets them in): signed in is enough here.
  if (rule === "self") {
    sessionUser(db, req, { roleless: true });
    return;
  }
  const user = sessionUser(db, req);
  if (rule === "signed-in") return;
  requireAnyAction(user, typeof rule === "string" ? [rule as Action] : rule);
}

/**
 * Puts every route's rule in front of it. Call before any route is registered: a route with no rule throws at
 * registration, so the app can't start with one unchecked.
 */
export function installAccess(app: FastifyInstance, db: Db): void {
  app.addHook("onRoute", (route: RouteOptions) => {
    const rules = new Map([route.method].flat().map((m) => [m, ruleFor(m, route.url)] as const));
    const guard: preHandlerAsyncHookHandler = async (req) => check(db, req, rules.get(req.method as HTTPMethods) ?? ruleFor(req.method, route.url));
    const own = route.preHandler;
    route.preHandler = own ? [guard, ...[own].flat()] : [guard];
  });
}
