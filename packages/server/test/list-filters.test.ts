import { describe, expect, it } from "vitest";
import { FLEETFIX_SUPPLIER_ID } from "@ffgp/shared";
import { addUser, call, makeApp, setUp, type App } from "./helpers";

const ok = (r: { status: number; body: any }) => {
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  return r.body;
};
const line = (unitPriceFils: number) => ({ kind: "labour", description: "Work", qty: 1, unitPriceFils, discountPct: 0 });

async function garage() {
  const app = await makeApp();
  const owner = await setUp(app);
  const get = async (url: string, token = owner) => ok(await call(app, "GET", url, token));
  const post = async (url: string, body: unknown = {}) => ok(await call(app, "POST", url, owner, body));
  return { app, owner, get, post };
}
type G = Awaited<ReturnType<typeof garage>>;

const customer = async (g: G, name: string, phone = "") => (await g.post("/api/customers", { name, phone })).customer;
async function estimate(g: G, customerId: string, docDate: string, fils: number) {
  const d = (await g.post("/api/documents", { type: "estimate", customerId, lines: [line(fils)], docDate })).document;
  return d as { id: string; number: string; grossFils: number };
}
const numbers = (rows: { number: string }[]) => rows.map((r) => r.number);

describe("document lists", () => {
  it("are in the order of the date they show, not of when they were typed in", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    const newer = await estimate(g, c.id, "2026-12-20", 10000);
    const backdated = await estimate(g, c.id, "2026-12-01", 10000);
    const middle = await estimate(g, c.id, "2026-12-10", 10000);
    expect(numbers((await g.get("/api/documents?type=estimate")).documents)).toEqual([newer.number, middle.number, backdated.number]);
  });

  it("filter by the date they show, both days included", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    await estimate(g, c.id, "2026-12-01", 10000);
    const b = await estimate(g, c.id, "2026-12-10", 10000);
    const d = await estimate(g, c.id, "2026-12-20", 10000);
    expect(numbers((await g.get("/api/documents?type=estimate&from=2026-12-10&to=2026-12-20")).documents)).toEqual([d.number, b.number]);
    expect(numbers((await g.get("/api/documents?type=estimate&to=2026-12-09")).documents)).toHaveLength(1);
  });

  it("total everything that matches, beyond the rows sent, without cancelled ones", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    await estimate(g, c.id, "2026-12-01", 10000);
    await estimate(g, c.id, "2026-12-02", 20000);
    const gone = await estimate(g, c.id, "2026-12-03", 40000);
    await g.post(`/api/documents/${gone.id}/cancel`, { remark: "Made twice" });
    const res = await g.get("/api/documents?type=estimate&cancelled=show&limit=1");
    expect(res.documents).toHaveLength(1);
    expect(res.more).toBe(true);
    expect(res.total).toEqual({ count: 2, amountFils: 31500, balanceFils: 0 });
  });

  it("a draft invoice counts in the total, but nobody owes it yet", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    const invoice = async () => (await g.post("/api/documents", { type: "invoice", customerId: c.id, lines: [line(10000)] })).document;
    await invoice();
    await g.post(`/api/documents/${(await invoice()).id}/issue`);
    expect((await g.get("/api/documents?type=invoice")).total).toEqual({ count: 2, amountFils: 21000, balanceFils: 10500 });
  });

  it("find a plate typed without its spaces", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    const v = (await g.post("/api/vehicles", { customerId: c.id, plate: "DXB K 48213" })).vehicle;
    await g.post("/api/documents", { type: "estimate", customerId: c.id, vehicleId: v.id, lines: [line(100)] });
    for (const q of ["K48213", "dxbk48213", "K-48213", "48213"]) expect((await g.get(`/api/documents?type=estimate&q=${q}`)).documents, q).toHaveLength(1);
    expect((await g.get("/api/documents?type=estimate&q=K48214")).documents).toHaveLength(0);
  });
});

describe("customers and vehicles", () => {
  it("are found by a plate without spaces and by VIN, naming the one vehicle found", async () => {
    const g = await garage();
    const fleet = await customer(g, "Fleet Co");
    await customer(g, "Someone Else");
    for (const [plate, vin] of [["DXB A 1", "JTDBR32E720000001"], ["DXB A 2", "JTDBR32E720000002"], ["DXB K 48213", "WDB9634031L000003"]])
      await g.post("/api/vehicles", { customerId: fleet.id, plate, vin });
    for (const q of ["K48213", "WDB9634031L000003", "L000003"]) {
      const { customers } = await g.get(`/api/customers?q=${q}`);
      expect(customers, q).toHaveLength(1);
      expect(customers[0], q).toMatchObject({ name: "Fleet Co", foundPlate: "DXB K 48213" });
      expect((await g.get(`/api/vehicles?q=${q}`)).vehicles, q).toHaveLength(1);
    }
    // Two of theirs match: none is named.
    expect((await g.get("/api/customers?q=JTDBR32E72")).customers[0].foundPlate).toBeNull();
  });

  it("a name's letters aren't looked for in VINs", async () => {
    const g = await garage();
    const c = await customer(g, "Fleet Co");
    await g.post("/api/vehicles", { customerId: c.id, plate: "DXB A 1", vin: "JTDBRSAEED0000001" });
    expect((await g.get("/api/customers?q=saeed")).customers).toHaveLength(0);
  });

  it("an archived vehicle isn't the one named", async () => {
    const g = await garage();
    const c = await customer(g, "Ahmed");
    const v = (await g.post("/api/vehicles", { customerId: c.id, plate: "DXB K 48213" })).vehicle;
    await g.post(`/api/vehicles/${v.id}/archive`);
    expect((await g.get("/api/customers?q=K48213")).customers[0].foundPlate).toBeNull();
  });
});

async function order(g: G, fields: Record<string, unknown>, fils: number) {
  return (await g.post("/api/purchase-orders", { supplierId: FLEETFIX_SUPPLIER_ID, lines: [{ description: "Filter", qty: 1, unitCostFils: fils }], ...fields })).purchaseOrder as { id: string; number: string };
}
const cancelOrder = async (app: App, token: string, id: string) => ok(await call(app, "PATCH", `/api/purchase-orders/${id}`, token, { status: "cancelled" }));

describe("purchase order list", () => {
  it("is in the order of the date it shows, and filters by it", async () => {
    const g = await garage();
    const newer = await order(g, { orderDate: "2026-12-20" }, 100);
    const older = await order(g, { orderDate: "2026-12-01" }, 100);
    expect(numbers((await g.get("/api/purchase-orders")).purchaseOrders)).toEqual([newer.number, older.number]);
    expect(numbers((await g.get("/api/purchase-orders?from=2026-12-02")).purchaseOrders)).toEqual([newer.number]);
  });

  it("is searched by number and supplier", async () => {
    const g = await garage();
    const s = (await g.post("/api/suppliers", { name: "Al Futtaim Parts" })).supplier;
    const a = await order(g, { supplierId: s.id }, 100);
    const b = await order(g, {}, 100);
    expect(numbers((await g.get("/api/purchase-orders?q=futtaim")).purchaseOrders)).toEqual([a.number]);
    expect(numbers((await g.get(`/api/purchase-orders?q=${b.number}`)).purchaseOrders)).toEqual([b.number]);
  });

  it("leaves cancelled ones out when asked, unless Cancelled is the status asked for; they never count in the total", async () => {
    const g = await garage();
    const a = await order(g, {}, 100);
    const gone = await order(g, {}, 5000);
    await cancelOrder(g.app, g.owner, gone.id);
    expect(numbers((await g.get("/api/purchase-orders?cancelled=hide")).purchaseOrders)).toEqual([a.number]);
    expect(numbers((await g.get("/api/purchase-orders?cancelled=hide&status=cancelled")).purchaseOrders)).toEqual([gone.number]);
    const all = await g.get("/api/purchase-orders?cancelled=show");
    expect(all.purchaseOrders).toHaveLength(2);
    expect(all.total).toEqual({ count: 1, amountFils: 100 });
  });

  it("gives no money total to someone who can't see costs", async () => {
    const g = await garage();
    await order(g, {}, 100);
    ok(await call(g.app, "POST", "/api/roles", g.owner, { name: "Storekeeper", permissions: { areas: { purchases: "view" }, rights: [] }, maxDiscountPct: 0 }));
    const roles = (await g.get("/api/roles")).roles as { id: string; name: string }[];
    const token = await addUser(g.app, g.owner, roles.find((r) => r.name === "Storekeeper")!.id, "store");
    const res = await g.get("/api/purchase-orders", token);
    expect(res.total).toEqual({ count: 1 });
    expect(res.purchaseOrders[0]).not.toHaveProperty("netFils");
  });
});

describe("money lists", () => {
  it("bills total what matches the tab, without void ones", async () => {
    const g = await garage();
    const s = (await g.post("/api/suppliers", { name: "Al Quoz Properties" })).supplier;
    const account = (await g.get("/api/books/accounts")).accounts.find((a: { type: string; active: boolean }) => a.type === "expense" && a.active);
    const bill = async (no: string, billDate: string, status: string) => (await g.post("/api/bills", {
      supplierId: s.id, supplierInvoiceNo: no, billDate, status, lines: [{ accountId: account.id, description: "Rent", netFils: 10000, vat: "none" }],
    })).bill;
    await bill("A", "2026-11-01", "posted");
    await bill("B", "2026-11-02", "posted");
    await bill("C", "2026-11-03", "draft");
    const gone = await bill("D", "2026-11-04", "posted");
    await g.post(`/api/bills/${gone.id}/void`, { reason: "Twice" });
    const all = await g.get("/api/bills?status=all&limit=2");
    expect(all.bills).toHaveLength(2);
    expect(all.more).toBe(true);
    expect(all.total).toEqual({ count: 3, amountFils: 30000, balanceFils: 20000 });
    // The tab is chosen before the page is cut: a draft behind newer bills is still found.
    const drafts = await g.get("/api/bills?status=draft&limit=1");
    expect(drafts.bills.map((b: { supplierInvoiceNo: string }) => b.supplierInvoiceNo)).toEqual(["C"]);
    expect(drafts.total).toEqual({ count: 1, amountFils: 10000, balanceFils: 0 });
  });

  it("payments made, expenses and receipts total everything that matches", async () => {
    const g = await garage();
    const s = (await g.post("/api/suppliers", { name: "Al Futtaim Parts" })).supplier;
    const cash = (await g.get("/api/money-accounts")).accounts.find((a: { moneyKind: string }) => a.moneyKind === "cash");
    const account = (await g.get("/api/books/accounts")).accounts.find((a: { type: string; active: boolean }) => a.type === "expense" && a.active);
    const c = await customer(g, "Ahmed");
    for (const [day, fils] of [["2026-11-01", 1000], ["2026-11-02", 2000], ["2026-11-03", 4000]] as const) {
      await g.post("/api/supplier-payments", { supplierId: s.id, amountFils: fils, method: "cash", paidFromAccountId: cash.id, paidAt: day });
      await g.post("/api/expenses", { date: day, accountId: account.id, description: "Fuel", netFils: fils, vat: "none", paidFromAccountId: cash.id });
      await g.post("/api/receipts", { customerId: c.id, amountFils: fils, method: "cash" });
    }
    for (const [url, key] of [["/api/supplier-payments", "payments"], ["/api/expenses", "expenses"]] as const) {
      const res = await g.get(`${url}?from=2026-11-02&limit=1`);
      expect(res[key], url).toHaveLength(1);
      expect(res.more, url).toBe(true);
      expect(res.total, url).toMatchObject({ count: 2, amountFils: 6000 });
    }
    const receipts = await g.get("/api/receipts?limit=1");
    expect(receipts.receipts).toHaveLength(1);
    expect(receipts).toMatchObject({ more: true, total: { count: 3, amountFils: 7000 } });
    expect((await g.get("/api/receipts?to=2020-01-01")).total).toEqual({ count: 0, amountFils: 0 });
  });
});
