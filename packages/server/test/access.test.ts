import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { installAccess, ROUTE_ACCESS } from "../src/access";
import { addUser, call, createPart, EMPLOYEE, makeApp, setUp, tempDir, type App } from "./helpers";
import { Db } from "../src/db";
import { queueMessage } from "../src/messages/outbox";

/** An Owner-made role, straight into the table (the roles API comes later). */
function addRole(app: App, id: string, name: string, permissions: object) {
  const t = new Date().toISOString();
  app.db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES (?, ?, ?, 0, NULL, ?, ?)", [
    id, name, JSON.stringify(permissions), t, t,
  ]);
}

/** Every key anywhere in a response (nested objects and arrays included). */
function keysOf(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysOf(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    out.add(k);
    keysOf(x, out);
  }
  return out;
}

// The fields "See costs & margins" adds today, per kind of response (a document's `netFils` is its selling total).
const COSTS = {
  document: ["costFils", "partsCostFils", "marginFils", "costPending", "uncostedLines"],
  part: ["avgCostFils", "stockValueFils", "unitCostFils"],
  reorder: ["unitCostFils"],
  po: ["unitCostFils", "packCostFils", "netFils", "coreFils", "receipts"],
};
const costKeysIn = (body: unknown, keys: string[]) => keys.filter((k) => keysOf(body).has(k));

describe("every route has an access rule", () => {
  it("a Parts viewer reads parts and nothing else", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    addRole(app, "parts_viewer", "Parts viewer", { areas: { inventory: "view" }, rights: [] });
    const viewer = await addUser(app, owner, "parts_viewer", "partsviewer");
    expect((await call(app, "GET", "/api/parts", viewer)).status).toBe(200);
    expect((await call(app, "POST", "/api/parts", viewer, { partNo: "X-1", name: "Filter", stocked: true, sellPriceFils: 100 })).status).toBe(403);
    expect((await call(app, "GET", "/api/customers", viewer)).status).toBe(403);
    expect((await call(app, "GET", "/api/books/trial-balance", viewer)).status).toBe(403);
    expect((await call(app, "GET", "/api/documents", viewer)).status).toBe(403);
    expect((await call(app, "GET", "/api/receipts", viewer)).status).toBe(403);
  });

  it("a Job writer picks a customer and a part on a job card, but can't open statements or see costs", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    addRole(app, "job_writer", "Job writer", { areas: { jobs: "edit" }, rights: [] });
    const writer = await addUser(app, owner, "job_writer", "jobwriter");
    const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed Khan", phone: "050 111 2222" })).body.customer;
    const vehicle = (await call(app, "POST", "/api/vehicles", owner, { customerId: customer.id, plate: "DXB A 1", make: "Nissan" })).body.vehicle;
    const part = await createPart(app, owner, {}, { qty: 10, unitCostFils: 2000 });

    // The pickers on the job card (Review Focus 2).
    const found = await call(app, "GET", "/api/customers?q=Ahmed", writer);
    expect(found.status).toBe(200);
    expect(found.body.customers.map((c: { id: string }) => c.id)).toContain(customer.id);
    expect((await call(app, "GET", `/api/customers/${customer.id}`, writer)).status).toBe(200);
    expect((await call(app, "GET", "/api/parts?q=Oil&picker=1", writer)).status).toBe(200);
    const job = await call(app, "POST", "/api/documents", writer, {
      type: "jobcard", customerId: customer.id, vehicleId: vehicle.id,
      lines: [{ kind: "part", partId: part.id, description: "Oil filter", qty: 1, unitPriceFils: 3500, discountPct: 0 }],
    });
    expect(job.status).toBe(200);

    // Not their screens.
    expect((await call(app, "GET", "/api/customers", writer)).status).toBe(200);
    expect((await call(app, "GET", `/api/customers/${customer.id}/statement`, writer)).status).toBe(403);
    expect((await call(app, "POST", "/api/customers", writer, { name: "New" })).status).toBe(403);
    expect((await call(app, "GET", "/api/documents?type=invoice", writer)).status).toBe(403);
    const list = await call(app, "GET", "/api/documents", writer);
    expect(list.status).toBe(200);
    expect(new Set(list.body.documents.map((d: { type: string }) => d.type))).toEqual(new Set(["jobcard"]));

    // No costs anywhere (Review Focus 5): the owner sees them, the writer doesn't.
    const ownerJob = await call(app, "GET", `/api/documents/${job.body.document.id}`, owner);
    expect(costKeysIn(ownerJob.body, COSTS.document)).toEqual(expect.arrayContaining(["partsCostFils", "marginFils"]));
    expect(costKeysIn((await call(app, "GET", `/api/documents/${job.body.document.id}`, writer)).body, COSTS.document)).toEqual([]);
    expect(costKeysIn(job.body, COSTS.document)).toEqual([]);
    const ownerPart = await call(app, "GET", `/api/parts/${part.id}`, owner);
    expect(costKeysIn(ownerPart.body, COSTS.part)).toEqual(expect.arrayContaining(["avgCostFils", "unitCostFils"]));
    const writerPart = await call(app, "GET", `/api/parts/${part.id}`, writer);
    expect(writerPart.status).toBe(200);
    expect(costKeysIn(writerPart.body, COSTS.part)).toEqual([]);
  });

  it("a buyer without See costs gets no cost fields from reorder or purchase orders", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    addRole(app, "buyer", "Buyer", { areas: { inventory: "edit", purchases: "edit", jobs: "edit" }, rights: [] });
    const buyer = await addUser(app, owner, "buyer", "buyer");
    const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Parts LLC" })).body.supplier;
    const part = await createPart(app, owner, { preferredSupplierId: supplier.id }, { qty: 1, unitCostFils: 2000 });
    await call(app, "POST", "/api/inventory/levels", owner, { items: [{ partId: part.id, reorderLevel: 5, maxLevel: 10 }] });
    const po = (await call(app, "POST", "/api/purchase-orders", owner, { supplierId: supplier.id, lines: [{ partId: part.id, description: "Oil filter", qty: 2, unitCostFils: 2000 }] })).body.purchaseOrder;

    const ownerReorder = await call(app, "GET", "/api/inventory/suggested-orders", owner);
    expect(costKeysIn(ownerReorder.body, COSTS.reorder)).toContain("unitCostFils");
    const reorder = await call(app, "GET", "/api/inventory/suggested-orders", buyer);
    expect(reorder.status).toBe(200);
    expect(reorder.body.suppliers.length).toBeGreaterThan(0);
    expect(costKeysIn(reorder.body, COSTS.reorder)).toEqual([]);

    expect(costKeysIn((await call(app, "GET", `/api/purchase-orders/${po.id}`, owner)).body, COSTS.po)).toEqual(expect.arrayContaining(["unitCostFils", "netFils"]));
    const one = await call(app, "GET", `/api/purchase-orders/${po.id}`, buyer);
    expect(one.status).toBe(200);
    expect(costKeysIn(one.body, COSTS.po)).toEqual([]);
    const all = await call(app, "GET", "/api/purchase-orders", buyer);
    expect(all.status).toBe(200);
    expect(costKeysIn(all.body, COSTS.po)).toEqual([]);
    expect(costKeysIn((await call(app, "GET", `/api/parts/${part.id}`, buyer)).body, COSTS.part)).toEqual([]);
    expect(costKeysIn((await call(app, "GET", "/api/parts", buyer)).body, COSTS.part)).toEqual([]);

    // Returns, cores and warranty claims carry cost prices too.
    const core = (await call(app, "POST", "/api/parts", owner, { partNo: "ALT-1", name: "Alternator", stocked: true, sellPriceFils: 9000, coreFils: 1500 })).body.part;
    const po2 = (await call(app, "POST", "/api/purchase-orders", owner, { supplierId: supplier.id, lines: [{ partId: core.id, description: "Alternator", qty: 2, unitCostFils: 4000 }] })).body.purchaseOrder;
    await call(app, "PATCH", `/api/purchase-orders/${po2.id}`, owner, { status: "sent" });
    expect((await call(app, "POST", `/api/purchase-orders/${po2.id}/receive`, owner, { supplierInvoiceNo: "S-2", lines: [{ poLineId: po2.lines[0].id, qty: 2, unitCostFils: 4000, coreFils: 1500 }] })).status).toBe(200);
    const ret = await call(app, "POST", "/api/supplier-returns", owner, { supplierId: supplier.id, kind: "return", reason: "Wrong one", lines: [{ partId: core.id, qty: 1, unitCreditFils: 4000 }] });
    expect(ret.status).toBe(200);
    const claim = await call(app, "POST", "/api/warranty-claims", owner, { supplierId: supplier.id, partId: core.id, reason: "Noisy" });
    expect(claim.status).toBe(200);
    expect((await call(app, "POST", `/api/warranty-claims/${claim.body.warrantyClaim.id}/resolve`, owner, { outcome: "credited", creditFils: 1000 })).status).toBe(200);
    const MONEY = ["netFils", "vatFils", "grossFils", "unitCostFils", "unitCreditFils", "valueFils", "depositFils"];
    const urls = ["/api/supplier-returns", `/api/supplier-returns/${ret.body.supplierReturn.id}`, "/api/cores", "/api/warranty-claims", `/api/warranty-claims/${claim.body.warrantyClaim.id}`];
    for (const url of urls) {
      const seen = costKeysIn((await call(app, "GET", url, owner)).body, MONEY);
      expect([url, seen.length > 0]).toEqual([url, true]);
      const res = await call(app, "GET", url, buyer);
      expect([url, res.status]).toEqual([url, 200]);
      expect([url, costKeysIn(res.body, MONEY)]).toEqual([url, []]);
    }
  });

  it("View reaches the lists, not the writes", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    addRole(app, "look", "Looker", { areas: { purchases: "view", payables: "view", payroll: "view" }, rights: [] });
    const look = await addUser(app, owner, "look", "looker");
    for (const url of ["/api/purchase-orders", "/api/suppliers", "/api/bills", "/api/expenses", "/api/money-accounts", "/api/employees", "/api/payroll/runs", "/api/inventory/suggested-orders"]) {
      expect([url, (await call(app, "GET", url, look)).status]).toEqual([url, 200]);
    }
    expect((await call(app, "POST", "/api/suppliers", look, { name: "X" })).status).toBe(403);
    expect((await call(app, "POST", "/api/employees", look, {})).status).toBe(403);
    expect((await call(app, "POST", "/api/purchase-orders", look, {})).status).toBe(403);
  });

  it("returns and claims belong to Purchases & suppliers, not to Bills", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    addRole(app, "pm", "Buyer and returns", { areas: { purchases: "edit", payables: "view" }, rights: [] });
    addRole(app, "bills", "Bills clerk", { areas: { payables: "edit" }, rights: [] });
    const pm = await addUser(app, owner, "pm", "purchasing");
    const bills = await addUser(app, owner, "bills", "billsclerk");
    const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Al Futtaim Parts" })).body.supplier;
    const part = (await call(app, "POST", "/api/parts", owner, { partNo: "OF-1", name: "Oil filter", stocked: true, sellPriceFils: 5000 })).body.part;
    const po = (await call(app, "POST", "/api/purchase-orders", owner, { supplierId: supplier.id, lines: [{ partId: part.id, description: "x", qty: 5, unitCostFils: 2000 }] })).body.purchaseOrder;
    await call(app, "PATCH", `/api/purchase-orders/${po.id}`, owner, { status: "sent" });
    expect((await call(app, "POST", `/api/purchase-orders/${po.id}/receive`, owner, { supplierInvoiceNo: "AF-1", vatFils: 500, lines: [{ poLineId: po.lines[0].id, qty: 5, unitCostFils: 2000 }] })).status).toBe(200);

    const ret = { supplierId: supplier.id, kind: "return", reason: "Wrong size", lines: [{ partId: part.id, qty: 1, unitCreditFils: 2000 }] };
    const claim = { supplierId: supplier.id, partId: part.id, reason: "Leaking seal" };
    const made = await call(app, "POST", "/api/supplier-returns", pm, ret);
    expect([made.status, made.body.error]).toEqual([200, undefined]);
    const claimed = await call(app, "POST", "/api/warranty-claims", pm, claim);
    expect([claimed.status, claimed.body.error]).toEqual([200, undefined]);
    for (const url of ["/api/supplier-returns", "/api/cores", "/api/warranty-claims"]) expect((await call(app, "GET", url, pm)).status).toBe(200);

    expect((await call(app, "POST", "/api/supplier-returns", bills, ret)).status).toBe(403);
    expect((await call(app, "POST", "/api/warranty-claims", bills, claim)).status).toBe(403);
    expect((await call(app, "POST", `/api/warranty-claims/${claimed.body.warrantyClaim.id}/resolve`, bills, { outcome: "rejected" })).status).toBe(403);
    expect((await call(app, "POST", "/api/cores/write-offs", bills, {})).status).toBe(403);
    for (const url of ["/api/supplier-returns", "/api/cores", "/api/warranty-claims"]) expect((await call(app, "GET", url, bills)).status).toBe(403);
  });

  it("Settings Edit alone can't move the books lock date or banking; unchanged values pass", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const admin = await addUser(app, owner, "admin");
    const current = (await call(app, "GET", "/api/settings", owner)).body.settings.books;
    // The screen sends the whole section: nothing changed, so it's accepted.
    expect((await call(app, "PUT", "/api/settings/books", admin, current)).status).toBe(200);
    const lock = await call(app, "PUT", "/api/settings/books", admin, { ...current, lockDate: "2026-01-31" });
    expect(lock.status).toBe(403);
    expect(lock.body.error).toMatch(/lock date/);
    expect((await call(app, "PUT", "/api/settings/books", admin, { ...current, startDate: "2026-01-01" })).status).toBe(403);
    expect((await call(app, "PUT", "/api/settings/books", admin, { ...current, methodAccounts: { ...current.methodAccounts, cash: "other" } })).status).toBe(403);
    expect((await call(app, "GET", "/api/settings", owner)).body.settings.books.lockDate).toBe(current.lockDate);
    // The Owner can.
    expect((await call(app, "PUT", "/api/settings/books", owner, { ...current, lockDate: "2026-01-31" })).status).toBe(200);
    // A role with the lock right can move the lock but not the start date.
    addRole(app, "locker", "Locker", { areas: { settings: "edit", books: "view" }, rights: ["books.lock"] });
    const locker = await addUser(app, owner, "locker", "locker");
    const now = (await call(app, "GET", "/api/settings", owner)).body.settings.books;
    expect((await call(app, "PUT", "/api/settings/books", locker, { ...now, lockDate: "2026-02-28" })).status).toBe(200);
    expect((await call(app, "PUT", "/api/settings/books", locker, { ...now, lockDate: "2026-02-28", startDate: "2026-01-01" })).status).toBe(403);
  });

  it("the message log shows each role only its own area's messages", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed Khan", phone: "050 111 2222" })).body.customer;
    const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Parts LLC" })).body.supplier;
    const emp = (await call(app, "POST", "/api/employees", owner, { ...EMPLOYEE, email: "ravi@example.com" })).body.employee;
    const base = { channel: "email", contactId: null, documentId: null, receiptId: null, attachment: null, body: "Hello" } as const;
    const cust = queueMessage(app.db, { ...base, event: "statement", customerId: customer.id, employeeId: null, recipient: "a@example.com", subject: "Statement", dedupeKey: "c" }, null);
    const slip = queueMessage(app.db, { ...base, event: "payslip", customerId: null, employeeId: emp.id, recipient: "ravi@example.com", subject: "Payslip", dedupeKey: "p" }, null);
    const vendor = queueMessage(app.db, { ...base, event: "purchase_order", customerId: null, employeeId: null, supplierId: supplier.id, recipient: "v@example.com", subject: "PO", dedupeKey: "v" }, null);
    const ids = async (token: string) => (await call(app, "GET", "/api/messages", token)).body.messages.map((m: { id: string }) => m.id).sort();
    const all = [cust.id, slip.id, vendor.id].sort();

    // Owner, Accountant and Advisor see what they saw before.
    expect(await ids(owner)).toEqual(all);
    expect(await ids(await addUser(app, owner, "accountant"))).toEqual(all);
    expect(await ids(await addUser(app, owner, "advisor"))).toEqual([cust.id]);

    // HR sees payslips only; purchases sees vendors only (a role with no customer-facing area).
    const hr = await addUser(app, owner, "hr_manager");
    expect(await ids(hr)).toEqual([slip.id]);
    expect((await call(app, "GET", `/api/messages/${slip.id}`, hr)).status).toBe(200);
    expect((await call(app, "GET", `/api/messages/${cust.id}`, hr)).status).toBe(404);
    expect((await call(app, "GET", `/api/messages/${vendor.id}`, hr)).status).toBe(404);
    addRole(app, "buyer_only", "Buyer only", { areas: { purchases: "view", inventory: "view" }, rights: [] });
    const buyer = await addUser(app, owner, "buyer_only", "buyeronly");
    expect(await ids(buyer)).toEqual([vendor.id]);
    expect((await call(app, "GET", `/api/messages/${vendor.id}`, buyer)).status).toBe(200);
    expect((await call(app, "GET", `/api/messages/${cust.id}`, buyer)).status).toBe(404);
    expect((await call(app, "GET", `/api/messages/${slip.id}`, buyer)).status).toBe(404);
    // The starter Purchase Manager sees vendors, and not payslips.
    const pm = await addUser(app, owner, "purchase_manager");
    expect(await ids(pm)).toContain(vendor.id);
    expect(await ids(pm)).not.toContain(slip.id);
  });

  it("money accounts show balances only to roles that see bills or the books", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const hr = await addUser(app, owner, "hr_manager");
    const accountant = await addUser(app, owner, "accountant");
    const hrList = await call(app, "GET", "/api/money-accounts", hr);
    expect(hrList.status).toBe(200);
    expect(hrList.body.accounts.length).toBeGreaterThan(0);
    expect(hrList.body.accounts[0]).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    expect(hrList.body.accounts.some((a: object) => "balanceFils" in a)).toBe(false);
    expect((await call(app, "GET", "/api/money-accounts", accountant)).body.accounts.every((a: object) => "balanceFils" in a)).toBe(true);
  });

  it("GET /api/settings leaves payroll out for roles without HR or Settings", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    const accountant = await addUser(app, owner, "accountant");
    expect((await call(app, "GET", "/api/settings", owner)).body.settings.payroll).toBeDefined();
    expect((await call(app, "GET", "/api/settings", accountant)).body.settings.payroll).toBeDefined();
    const s = (await call(app, "GET", "/api/settings", advisor)).body.settings;
    expect(s.payroll).toBeUndefined();
    expect(s.documents).toBeDefined();
  });

  it("integrations are the Owner's alone", async () => {
    const app = await makeApp(undefined, { integrations: { publicUrl: "https://cloud.test" } });
    const owner = await setUp(app);
    addRole(app, "admin2", "Settings admin", { areas: { settings: "edit" }, rights: [] });
    const admin = await addUser(app, owner, "admin2", "admin2");
    expect((await call(app, "GET", "/api/integrations", owner)).status).toBe(200);
    expect((await call(app, "GET", "/api/integrations", admin)).status).toBe(403);
    expect((await call(app, "GET", "/api/integrations/whatsapp", admin)).status).toBe(403);
    expect((await call(app, "POST", "/api/integrations/zoho/connect", admin, {})).status).toBe(403);
    // Settings itself is theirs.
    expect((await call(app, "GET", "/api/settings/overview", admin)).status).toBe(200);
  });

  it("a route registered without a rule stops the app", async () => {
    const db = Db.open(tempDir());
    const app = Fastify();
    installAccess(app, db);
    expect(() => app.get("/api/not-in-the-table", async () => ({}))).toThrow("No access rule for GET /api/not-in-the-table");
    await app.close();
    db.close();
  });

  it("the table lists no route that doesn't exist", async () => {
    const app = await makeApp(undefined, { integrations: { publicUrl: "https://cloud.test" } });
    const registered = new Set(app.routeList);
    const unused = Object.keys(ROUTE_ACCESS).filter((k) => !registered.has(k));
    expect(unused).toEqual([]);
  });

  it("public routes answer without a session; others need one", async () => {
    const app = await makeApp();
    await setUp(app);
    expect((await call(app, "GET", "/api/health")).status).toBe(200);
    expect((await call(app, "GET", "/api/setup/status")).status).toBe(200);
    expect((await call(app, "GET", "/api/parts")).status).toBe(401);
    expect((await call(app, "GET", "/api/documents")).status).toBe(401);
    expect((await call(app, "GET", "/api/me")).status).toBe(401);
  });
});
