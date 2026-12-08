import { describe, expect, it } from "vitest";
import { addDays, dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp, type App } from "./helpers";

const today = () => dubaiDate(new Date().toISOString());
const LABOUR = { kind: "labour", description: "Service", qty: 1, unitPriceFils: 10000, discountPct: 0 };

/** A garage whose books start 40 days ago, with a credit customer (30 days) and a supplier. */
async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -40) })).status).toBe(200);
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Fleet LLC", kind: "company", creditAllowed: true, termsDays: 30 })).body.customer;
  const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Al Futtaim Parts" })).body.supplier;
  const create = (body: Record<string, unknown>) => call(app, "POST", "/api/documents", owner, { customerId: customer.id, lines: [LABOUR], ...body });
  const patch = (id: string, body: Record<string, unknown>) => call(app, "PATCH", `/api/documents/${id}`, owner, body);
  const issue = (id: string, body: Record<string, unknown> = {}) => call(app, "POST", `/api/documents/${id}/issue`, owner, body);
  return { app, owner, customer, supplier, create, patch, issue };
}

/** The date of the entry with this post key. */
const entryDate = (app: App, postKey: string) => app.db.get<{ date: string }>("SELECT date FROM journal_entries WHERE post_key = ?", [postKey])?.date;

describe("dates on job cards and estimates", () => {
  it("a job card's date in is today unless chosen; its promised date can't be before it", async () => {
    const g = await garage();
    const plain = (await g.create({ type: "jobcard" })).body.document;
    expect(plain).toMatchObject({ docDate: today(), promisedDate: null, validUntil: null });

    const back = addDays(today(), -3);
    const job = (await g.create({ type: "jobcard", docDate: back, promisedDate: addDays(back, 2) })).body.document;
    expect(job).toMatchObject({ docDate: back, promisedDate: addDays(back, 2) });

    expect((await g.create({ type: "jobcard", docDate: back, promisedDate: addDays(back, -1) })).body.error).toBe("The promised date can't be before the date in");
    expect((await g.patch(job.id, { promisedDate: addDays(back, -1) })).body.error).toBe("The promised date can't be before the date in");
    const moved = (await g.patch(job.id, { docDate: addDays(back, -1), promisedDate: null })).body.document;
    expect(moved).toMatchObject({ docDate: addDays(back, -1), promisedDate: null });
    // A job card always has a date in: clearing it keeps the one it had.
    expect((await g.patch(job.id, { docDate: null })).body.document.docDate).toBe(addDays(back, -1));
    expect((await g.create({ type: "jobcard", docDate: "2026-02-30" })).status).toBe(400);
  });

  it("an estimate has a date and a valid-until that isn't before it", async () => {
    const g = await garage();
    const est = (await g.create({ type: "estimate", validUntil: addDays(today(), 14) })).body.document;
    expect(est).toMatchObject({ docDate: today(), validUntil: addDays(today(), 14) });
    expect((await g.patch(est.id, { validUntil: addDays(today(), -1) })).body.error).toBe("Valid until can't be before the estimate date");
    // Only a job card is promised, only an estimate has a valid-until.
    expect((await g.patch(est.id, { promisedDate: today() })).body.document.promisedDate).toBeNull();
  });

  it("a job card made from an estimate comes in today", async () => {
    const g = await garage();
    const est = (await g.create({ type: "estimate", docDate: addDays(today(), -5) })).body.document;
    const job = (await call(g.app, "POST", `/api/documents/${est.id}/convert`, g.owner, {})).body.document;
    expect(job).toMatchObject({ type: "jobcard", docDate: today() });
  });
});

describe("an invoice's date", () => {
  it("is blank on the draft (the day it's issued) and today when issued", async () => {
    const g = await garage();
    const inv = (await g.create({ type: "invoice" })).body.document;
    expect(inv.docDate).toBeNull();
    const issued = (await g.issue(inv.id)).body.document;
    expect(issued).toMatchObject({ docDate: today(), dueDate: addDays(today(), 30) });
    expect(dubaiDate(issued.issuedAt)).toBe(today());
  });

  it("can be dated back: the books, due date and activity log follow it", async () => {
    const g = await garage();
    const day = addDays(today(), -10);
    const inv = (await g.create({ type: "invoice", docDate: day })).body.document;
    expect(inv.docDate).toBe(day);
    const res = await g.issue(inv.id);
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ docDate: day, issuedAt: `${day}T08:00:00.000Z`, dueDate: addDays(day, 30) });
    expect(res.body.warning).toBeUndefined();
    postPending(g.app.db);
    expect(entryDate(g.app, `invoice:${inv.id}`)).toBe(day);
    expect(g.app.db.get("SELECT action FROM audit_log WHERE action = 'document.dated'")).toBeTruthy();
  });

  it("a date given when issuing wins over the draft's", async () => {
    const g = await garage();
    const inv = (await g.create({ type: "invoice", docDate: addDays(today(), -2) })).body.document;
    expect((await g.issue(inv.id, { date: addDays(today(), -4) })).body.document.docDate).toBe(addDays(today(), -4));
  });

  it("can't be in the future, in a locked month or before the books start", async () => {
    const g = await garage();
    expect((await g.create({ type: "invoice", docDate: addDays(today(), 1) })).body.error).toBe("The date can't be in the future");
    const inv = (await g.create({ type: "invoice" })).body.document;
    expect((await g.issue(inv.id, { date: addDays(today(), 1) })).body.error).toBe("The date can't be in the future");
    expect((await g.issue(inv.id, { date: addDays(today(), -60) })).body.error).toMatch(/^The books start on/);
    expect((await call(g.app, "PUT", "/api/settings/books", g.owner, { startDate: addDays(today(), -40), lockDate: addDays(today(), -10) })).status).toBe(200);
    expect((await g.issue(inv.id, { date: addDays(today(), -10) })).body.error).toMatch(/^The books are locked up to/);
    expect((await g.patch(inv.id, { docDate: addDays(today(), -12) })).body.error).toMatch(/^The books are locked up to/);
    // Refused, it is still a draft.
    expect((await call(g.app, "GET", `/api/documents/${inv.id}`, g.owner)).body.document.status).toBe("draft");
    expect((await g.issue(inv.id, { date: addDays(today(), -9) })).status).toBe(200);
  });

  it("warns (doesn't refuse) when the numbers and dates are out of order", async () => {
    const g = await garage();
    const first = (await g.create({ type: "invoice" })).body.document;
    const second = (await g.create({ type: "invoice" })).body.document;
    expect((await g.issue(first.id)).body.warning).toBeUndefined();
    const res = await g.issue(second.id, { date: addDays(today(), -3) });
    expect(res.status).toBe(200);
    expect(res.body.warning).toMatch(new RegExp(`^${first.number} has an earlier number but is dated`));
  });

  it("a credit note can be dated, but not before its invoice", async () => {
    const g = await garage();
    const inv = (await g.create({ type: "invoice", docDate: addDays(today(), -6) })).body.document;
    await g.issue(inv.id);
    const credit = (body: Record<string, unknown>) => call(g.app, "POST", `/api/documents/${inv.id}/credit-notes`, g.owner, { reason: "Goodwill", ...body });
    expect((await credit({ date: addDays(today(), -7) })).body.error).toMatch(/^A credit note can't be dated before its invoice/);
    expect((await credit({ date: addDays(today(), 1) })).body.error).toBe("The date can't be in the future");
    const cn = (await credit({ date: addDays(today(), -5) })).body.document;
    expect(cn).toMatchObject({ docDate: addDays(today(), -5), issuedAt: `${addDays(today(), -5)}T08:00:00.000Z` });
    postPending(g.app.db);
    expect(entryDate(g.app, `credit_note:${cn.id}`)).toBe(addDays(today(), -5));
  });

  it("a payment can't be dated in the future", async () => {
    const g = await garage();
    const inv = (await g.create({ type: "invoice" })).body.document;
    await g.issue(inv.id);
    const tomorrow = `${addDays(today(), 2)}T08:00:00.000Z`;
    expect((await call(g.app, "POST", `/api/documents/${inv.id}/payments`, g.owner, { amountFils: 100, method: "cash", paidAt: tomorrow })).body.error)
      .toBe("The payment date can't be in the future");
    expect((await call(g.app, "POST", "/api/receipts", g.owner, { customerId: g.customer.id, amountFils: 100, method: "cash", receivedAt: tomorrow })).body.error)
      .toBe("The payment date can't be in the future");
    const back = `${addDays(today(), -2)}T08:00:00.000Z`;
    expect((await call(g.app, "POST", "/api/receipts", g.owner, { customerId: g.customer.id, amountFils: 100, method: "cash", receivedAt: back })).status).toBe(200);
  });
});

describe("dates on purchases", () => {
  async function po(g: Awaited<ReturnType<typeof garage>>, body: Record<string, unknown> = {}) {
    const part = (await call(g.app, "POST", "/api/parts", g.owner, { partNo: `P-${Math.random().toString(36).slice(2, 7)}`, name: "Filter", stocked: true, sellPriceFils: 5000 })).body.part;
    return call(g.app, "POST", "/api/purchase-orders", g.owner, { supplierId: g.supplier.id, lines: [{ partId: part.id, description: "Filter", qty: 2, unitCostFils: 1000 }], ...body });
  }

  it("an order date (today when sent, unless chosen) and an expected date not before it", async () => {
    const g = await garage();
    const draft = (await po(g)).body.purchaseOrder;
    expect(draft).toMatchObject({ orderDate: null, expectedDate: null });
    const sent = (await call(g.app, "PATCH", `/api/purchase-orders/${draft.id}`, g.owner, { status: "sent", expectedDate: addDays(today(), 3) })).body.purchaseOrder;
    expect(sent).toMatchObject({ orderDate: today(), expectedDate: addDays(today(), 3) });

    const back = addDays(today(), -4);
    const chosen = (await po(g, { orderDate: back, expectedDate: addDays(back, 1) })).body.purchaseOrder;
    expect(chosen).toMatchObject({ orderDate: back, expectedDate: addDays(back, 1) });
    expect((await call(g.app, "PATCH", `/api/purchase-orders/${chosen.id}`, g.owner, { status: "sent" })).body.purchaseOrder.orderDate).toBe(back);
    expect((await po(g, { orderDate: back, expectedDate: addDays(back, -1) })).body.error).toBe("The expected date can't be before the order date");
    const list = (await call(g.app, "GET", "/api/purchase-orders", g.owner)).body.purchaseOrders;
    expect(list.find((p: { id: string }) => p.id === chosen.id)).toMatchObject({ orderDate: back });
  });

  it("goods received on a chosen day (not the future); the books use it when there's no supplier invoice date", async () => {
    const g = await garage();
    const order = (await po(g)).body.purchaseOrder;
    await call(g.app, "PATCH", `/api/purchase-orders/${order.id}`, g.owner, { status: "sent" });
    const receive = (body: Record<string, unknown>) =>
      call(g.app, "POST", `/api/purchase-orders/${order.id}/receive`, g.owner, { vatFils: 0, lines: [{ poLineId: order.lines[0].id, qty: 1, unitCostFils: 1000 }], ...body });
    expect((await receive({ receivedDate: addDays(today(), 1) })).body.error).toBe("The received date can't be in the future");
    const got = (await receive({ receivedDate: addDays(today(), -2) })).body.purchaseOrder;
    const receipt = got.receipts.at(-1);
    expect(receipt.receivedDate).toBe(addDays(today(), -2));
    postPending(g.app.db);
    expect(entryDate(g.app, `goods_receipt:${receipt.id}`)).toBe(addDays(today(), -2));
  });

  it("returns, core write-offs and warranty claims take a date", async () => {
    const g = await garage();
    const part = (await call(g.app, "POST", "/api/parts", g.owner, { partNo: "BAT-1", name: "Battery", stocked: true, sellPriceFils: 30000, coreFils: 2000 })).body.part;
    const order = (await call(g.app, "POST", "/api/purchase-orders", g.owner, { supplierId: g.supplier.id, lines: [{ partId: part.id, description: "Battery", qty: 3, unitCostFils: 20000 }] })).body.purchaseOrder;
    await call(g.app, "PATCH", `/api/purchase-orders/${order.id}`, g.owner, { status: "sent" });
    expect((await call(g.app, "POST", `/api/purchase-orders/${order.id}/receive`, g.owner, { vatFils: 0, lines: [{ poLineId: order.lines[0].id, qty: 3, unitCostFils: 20000 }] })).status).toBe(200);

    const ret = (date: string) => call(g.app, "POST", "/api/supplier-returns", g.owner, { supplierId: g.supplier.id, kind: "return", reason: "Wrong size", date, lines: [{ partId: part.id, qty: 1, unitCreditFils: 20000 }] });
    expect((await ret(addDays(today(), 1))).body.error).toBe("The date can't be in the future");
    const before = g.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM supplier_returns")!.n;
    expect(before).toBe(0);
    const r = (await ret(addDays(today(), -1))).body.supplierReturn;
    expect(r).toMatchObject({ date: addDays(today(), -1), number: "RTS-00001" });
    postPending(g.app.db);
    expect(entryDate(g.app, `supplier_return:${r.id}`)).toBe(addDays(today(), -1));

    const w = await call(g.app, "POST", "/api/cores/write-offs", g.owner, { supplierId: g.supplier.id, partId: part.id, qty: 1, reason: "Customer kept it", date: addDays(today(), -2) });
    expect(w.status).toBe(200);
    const wo = g.app.db.get<{ id: string; writeoff_date: string }>("SELECT id, writeoff_date FROM core_writeoffs")!;
    expect(wo.writeoff_date).toBe(addDays(today(), -2));
    postPending(g.app.db);
    expect(entryDate(g.app, `core_writeoff:${wo.id}`)).toBe(addDays(today(), -2));

    const claim = (date: string) => call(g.app, "POST", "/api/warranty-claims", g.owner, { supplierId: g.supplier.id, partId: part.id, reason: "Dead cell", date });
    expect((await claim(addDays(today(), 1))).body.error).toBe("The claim date can't be in the future");
    expect((await claim(addDays(today(), -3))).body.warrantyClaim).toMatchObject({ claimDate: addDays(today(), -3), number: "WC-00001" });
  });
});
