import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { addUser, call, makeApp, setUp, type App } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const today = () => dubaiDate(new Date().toISOString());

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Al Quoz Properties", termsDays: 30 })).body.supplier;
  const save = (body: Record<string, unknown>, id?: string, token = owner) =>
    call(app, id ? "PUT" : "POST", id ? `/api/bills/${id}` : "/api/bills", token, {
      supplierId: supplier.id, supplierInvoiceNo: "R-1", billDate: addDays(today(), -5), lines: [{ accountId: RENT, description: "Bay rent", netFils: 10000 }], ...body,
    });
  const pay = (amountFils: number, billId: string) =>
    call(app, "POST", "/api/supplier-payments", owner, {
      supplierId: supplier.id, amountFils, method: "bank_transfer", paidFromAccountId: A.bank.id, allocations: [{ target: "bill", id: billId, amountFils }],
    });
  const owed = async () => (await call(app, "GET", `/api/suppliers/${supplier.id}`, owner)).body.supplier.balanceFils;
  return { app, owner, supplier, save, pay, owed };
}

const live = (app: App, id: string) => {
  postPending(app.db);
  return Object.fromEntries(app.db.all<{ code: string; d: number }>(
    `SELECT a.code, SUM(l.debit_fils - l.credit_fils) AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
     WHERE e.source_id = ? GROUP BY a.code HAVING d <> 0`, [id]).map((r) => [r.code, r.d]));
};
const lock = (app: App, day: string) =>
  app.db.run("INSERT INTO settings (key, value) VALUES ('books.lockDate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(day)]);

describe("bills like Zoho", () => {
  it("draft is owed nothing and posts nothing", async () => {
    const { app, save, owed } = await garage();
    const res = await save({ status: "draft" });
    expect(res.status).toBe(200);
    expect(res.body.bill).toMatchObject({ status: "draft", displayStatus: "draft", owedFils: 0 });
    expect(live(app, res.body.bill.id)).toEqual({});
    expect(await owed()).toBe(0);
    const open = await save({ status: "posted" }, res.body.bill.id);
    expect(open.body.bill.displayStatus).toBe("open");
    expect(live(app, res.body.bill.id)).toEqual({ "6010": 10000, "1300": 500, "2000": -10500 });
  });

  it("edit changes lines and books", async () => {
    const { app, save, owed } = await garage();
    const b = (await save({})).body.bill;
    const res = await save({ lines: [{ accountId: RENT, description: "Bay rent", netFils: 12000 }, { accountId: CHARGES, description: "Fee", netFils: 1000, vat: "none" }] }, b.id);
    expect(res.status).toBe(200);
    expect(res.body.bill).toMatchObject({ netFils: 13000, vatFils: 600, grossFils: 13600, revision: 1 });
    expect(res.body.bill.lines.map((l: { description: string }) => l.description)).toEqual(["Bay rent", "Fee"]);
    expect(live(app, b.id)).toEqual({ "6010": 12000, "6030": 1000, "1300": 600, "2000": -13600 });
    expect(await owed()).toBe(13600);
    expect(app.db.all("SELECT description FROM supplier_bill_lines WHERE bill_id = ? ORDER BY position", [b.id])).toEqual([{ description: "Bay rent" }, { description: "Fee" }]);
  });

  it("edit below paid refused", async () => {
    const { save, pay } = await garage();
    const b = (await save({})).body.bill;
    await pay(8000, b.id);
    const res = await save({ lines: [{ accountId: RENT, description: "Bay rent", netFils: 5000 }] }, b.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Payments of AED 80.00 are applied to this bill");
    expect((await save({ lines: [{ accountId: RENT, description: "Bay rent", netFils: 9000 }] }, b.id)).body.bill.displayStatus).toBe("partially_paid");
  });

  it("void keeps it listed as void", async () => {
    const { app, owner, save, owed } = await garage();
    const b = (await save({})).body.bill;
    const res = await call(app, "POST", `/api/bills/${b.id}/void`, owner, { reason: "Entered twice" });
    expect(res.status).toBe(200);
    expect(res.body.bill).toMatchObject({ status: "cancelled", displayStatus: "void", cancelReason: "Entered twice", owedFils: 0 });
    expect(live(app, b.id)).toEqual({});
    expect(await owed()).toBe(0);
    expect((await call(app, "GET", "/api/bills?status=void", owner)).body.bills.map((x: { id: string }) => x.id)).toEqual([b.id]);
  });

  it("delete hides it and reverses", async () => {
    const { app, owner, save, owed } = await garage();
    const b = (await save({})).body.bill;
    expect((await call(app, "DELETE", `/api/bills/${b.id}`, owner)).status).toBe(200);
    expect(live(app, b.id)).toEqual({});
    expect(await owed()).toBe(0);
    expect((await call(app, "GET", "/api/bills", owner)).body.bills).toEqual([]);
    expect((await call(app, "GET", `/api/bills/${b.id}`, owner)).status).toBe(404);
    // A draft is gone for good.
    const d = (await save({ status: "draft" })).body.bill;
    await call(app, "DELETE", `/api/bills/${d.id}`, owner);
    expect(app.db.get("SELECT 1 FROM supplier_bills WHERE id = ?", [d.id])).toBeUndefined();
  });

  it("paid bill can't be voided or deleted", async () => {
    const { app, owner, save, pay } = await garage();
    const b = (await save({})).body.bill;
    await pay(1000, b.id);
    for (const [m, url] of [["POST", `/api/bills/${b.id}/void`], ["DELETE", `/api/bills/${b.id}`]] as const) {
      const res = await call(app, m, url, owner, { reason: "x" });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("Remove the payments first");
    }
  });

  it("locked bill can't be edited, voided or deleted", async () => {
    const { app, owner, save } = await garage();
    const b = (await save({})).body.bill;
    lock(app, addDays(today(), -3));
    expect((await save({ notes: "x" }, b.id)).status).toBe(400);
    expect((await call(app, "POST", `/api/bills/${b.id}/void`, owner, { reason: "x" })).status).toBe(400);
    expect((await call(app, "DELETE", `/api/bills/${b.id}`, owner)).status).toBe(400);
  });

  it("edit can't move date into lock", async () => {
    const { app, save } = await garage();
    const b = (await save({})).body.bill;
    lock(app, addDays(today(), -10));
    const res = await save({ billDate: addDays(today(), -12) }, b.id);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^The books are locked up to /);
  });

  it("clone makes a draft", async () => {
    const { app, owner, save } = await garage();
    const b = (await save({ lines: [{ accountId: RENT, description: "Bay rent", netFils: 10000 }, { accountId: CHARGES, description: "Fee", netFils: 500, vat: "none" }] })).body.bill;
    const res = await call(app, "POST", `/api/bills/${b.id}/clone`, owner);
    expect(res.status).toBe(200);
    expect(res.body.bill).toMatchObject({ status: "draft", billDate: today(), supplierInvoiceNo: "R-1 (copy)", grossFils: 11000 });
    expect(res.body.bill.id).not.toBe(b.id);
  });

  it("bulk delete reports each", async () => {
    const { app, owner, save, pay } = await garage();
    const a = (await save({ supplierInvoiceNo: "A" })).body.bill;
    const paid = (await save({ supplierInvoiceNo: "PAID" })).body.bill;
    const c = (await save({ supplierInvoiceNo: "C" })).body.bill;
    await pay(1000, paid.id);
    const res = await call(app, "POST", "/api/bills/bulk", owner, { action: "delete", ids: [a.id, paid.id, c.id] });
    expect(res.status).toBe(200);
    expect(res.body.done.sort()).toEqual([a.id, c.id].sort());
    expect(res.body.failed).toEqual([{ id: paid.id, number: "PAID", reason: "Remove the payments first" }]);
  });

  it("user without books.delete can't void", async () => {
    const { app, owner, save } = await garage();
    const b = (await save({})).body.bill;
    app.db.run(
      "INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('clerk', 'Clerk', ?, 0, NULL, ?, ?)",
      [JSON.stringify({ areas: { payables: "edit" }, rights: [] }), new Date().toISOString(), new Date().toISOString()],
    );
    const clerk = await addUser(app, owner, "clerk", "clerk");
    expect((await save({ notes: "fine" }, b.id, clerk)).status).toBe(200);
    expect((await call(app, "POST", `/api/bills/${b.id}/void`, clerk, { reason: "x" })).status).toBe(403);
    expect((await call(app, "DELETE", `/api/bills/${b.id}`, clerk)).status).toBe(403);
  });

  it("duplicate supplier invoice check ignores drafts", async () => {
    const { save } = await garage();
    await save({ status: "draft", supplierInvoiceNo: "DUP" });
    expect((await save({ supplierInvoiceNo: "DUP" })).status).toBe(200);
  });

  it("lists by display status and search", async () => {
    const { app, owner, save } = await garage();
    await save({ supplierInvoiceNo: "OLD", billDate: addDays(today(), -50), dueDate: addDays(today(), -20) });
    await save({ supplierInvoiceNo: "NEW" });
    await save({ supplierInvoiceNo: "DRAFT", status: "draft" });
    const ids = async (q: string) => (await call(app, "GET", `/api/bills?${q}`, owner)).body.bills.map((b: { supplierInvoiceNo: string }) => b.supplierInvoiceNo).sort();
    expect(await ids("status=overdue")).toEqual(["OLD"]);
    expect(await ids("status=open")).toEqual(["NEW"]);
    expect(await ids("status=draft")).toEqual(["DRAFT"]);
    expect(await ids("q=ne")).toEqual(["NEW"]);
    expect(await ids("")).toEqual(["DRAFT", "NEW", "OLD"]);
  });
});
