import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { reconcileDocumentStock } from "../src/stock";
import { buildApp } from "../src/app";
import { addUser, approveJob, call, createPart, makeApp, onHand, setUp, tempDir } from "./helpers";

const dayOffset = (days: number) => dubaiDate(new Date(Date.now() + days * 86_400_000).toISOString());
const today = () => dayOffset(0);
const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const line = (partId: string, qty: number, description = "Oil filter", unitPriceFils = 5000) =>
  ({ kind: "part", partId, description, qty, unitPriceFils, discountPct: 0 });

/** A garage with an oil filter (10 on the shelf), brake pads (6) and engine oil (4), books started 10 days ago. */
async function world(postsBooks = true) {
  const app = await makeApp(undefined, { postsBooks });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: dayOffset(-10) })).status).toBe(200);
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true })).body.customer;
  const walkIn = (await call(app, "POST", "/api/customers", owner, { name: "Cash", walkIn: true })).body.customer;
  const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 10, unitCostFils: 2000 });
  const pads = await createPart(app, owner, { partNo: "BP-1", name: "Brake pads" }, { qty: 6, unitCostFils: 3000 });
  const oil = await createPart(app, owner, { partNo: "EO-1", name: "Engine oil" }, { qty: 4, unitCostFils: 1500 });
  const get = async (id: string) => (await call(app, "GET", `/api/documents/${id}`, owner)).body.document;
  const issue = (id: string, body: Record<string, unknown> = {}, token = owner) => call(app, "POST", `/api/documents/${id}/issue`, token, body);
  /** A direct invoice (no job card), issued. */
  const invoice = async (lines: unknown[], customerId = customer.id) => {
    const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId, lines })).body.document;
    const res = await issue(d.id);
    expect(res.status).toBe(200);
    return res.body.document;
  };
  /** A job card taken through to an issued invoice: returns the job card and the invoice. */
  const fromJob = async (lines: unknown[], customerId = customer.id) => {
    const job = (await call(app, "POST", "/api/documents", owner, { type: "jobcard", customerId, lines })).body.document;
    await approveJob(app, owner, job.id);
    for (const s of ["start", "ready_for_qc", "qc_passed"]) expect((await call(app, "POST", `/api/documents/${job.id}/step`, owner, { step: s })).status).toBe(200);
    const draft = (await call(app, "POST", `/api/documents/${job.id}/convert`, owner, {})).body.document;
    const res = await issue(draft.id);
    expect(res.status).toBe(200);
    return { job, inv: res.body.document };
  };
  const pay = (amountFils: number, method = "cash", customerId = customer.id) => call(app, "POST", "/api/receipts", owner, { customerId, amountFils, method });
  const cancel = (id: string, body: Record<string, unknown> = {}, token = owner) =>
    call(app, "POST", `/api/documents/${id}/cancel`, token, { remark: "Wrong prices", ...body });
  const reissue = async (id: string) => {
    const res = await cancel(id, { money: "reissue" });
    expect(res.status).toBe(200);
    return get(res.body.correctedId);
  };
  const setLines = async (id: string, lines: unknown[]) => {
    const res = await call(app, "PUT", `/api/documents/${id}/lines`, owner, { lines });
    expect(res.status).toBe(200);
    return res.body.document;
  };
  const balance = async (id = customer.id) => (await call(app, "GET", `/api/customers/${id}`, owner)).body.customer;
  const shelf = (partId: string) => onHand(app, owner, partId);
  const entries = (where: string) => {
    postPending(app.db);
    return app.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM journal_entries WHERE ${where}`)!.n;
  };
  return { app, owner, customer, walkIn, filter, pads, oil, get, issue, invoice, fromJob, pay, cancel, reissue, setLines, balance, shelf, entries };
}

describe("cancel and re-issue: a corrected draft holding the money", () => {
  it("re-issue from a job card", async () => {
    const w = await world();
    const { job, inv } = await w.fromJob([line(w.filter.id, 2)]);
    expect(inv.totals.grossFils).toBe(10500);
    await w.pay(10500);
    expect(await w.shelf(w.filter.id)).toBe(8);
    const res = await w.cancel(inv.id, { money: "reissue" });
    expect(res.status).toBe(200);
    const old = res.body.document;
    expect(old.cancelled).not.toBeNull();
    expect(old.cancelledBy).toEqual({ creditNote: "CN-00001" });
    const draft = await w.get(res.body.correctedId);
    expect(old.reissuedAs).toEqual({ id: draft.id, number: draft.number, cancelled: false });
    expect(draft.status).toBe("draft");
    expect(draft.number).not.toBe(inv.number);
    expect(draft.lines.map((l: { partId: string; qty: number; unitPriceFils: number }) => [l.partId, l.qty, l.unitPriceFils])).toEqual([[w.filter.id, 2, 5000]]);
    expect(draft.reissueOf).toEqual({ id: inv.id, number: inv.number, customerId: w.customer.id, customerName: "Gulf Fleet LLC" });
    expect(draft.heldFils).toBe(10500);
    expect(draft.source).toMatchObject({ id: job.id });
    expect(draft.stockChanges).toEqual([]);
    // Nothing went back on the shelf (the credit note left every part with the car).
    expect(await w.shelf(w.filter.id)).toBe(8);
    const j = await w.get(job.id);
    expect(j.status).toBe("converted");
    expect(j.derived).toMatchObject({ id: draft.id });
    const c = await w.balance();
    expect([c.creditFils, c.availableCreditFils, c.heldCreditFils]).toEqual([10500, 0, 10500]);
  });

  it("issuing the corrected invoice moves the money", async () => {
    const w = await world();
    const { inv } = await w.fromJob([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    expect((await call(w.app, "PATCH", `/api/documents/${draft.id}`, w.owner, { docDate: dayOffset(-1) })).status).toBe(200);
    const res = await w.issue(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "paid", heldFils: 0, docDate: dayOffset(-1), paidFils: 10500 });
    const c = await w.balance();
    expect([c.balanceFils, c.creditFils, c.availableCreditFils]).toEqual([0, 0, 0]);
    expect(await w.shelf(w.filter.id)).toBe(8);
  });

  it("smaller corrected invoice: refund the difference", async () => {
    const w = await world();
    const { inv } = await w.fromJob([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    expect((await w.setLines(draft.id, [line(w.filter.id, 2, "Oil filter", 4000)])).totals.grossFils).toBe(8400);
    const none = await w.issue(draft.id);
    expect([none.status, none.body.error]).toEqual([400, `AED 21.00 is left over from ${inv.number}: refund it or keep it as credit`]);
    const over = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2101, method: "cash", date: today() } });
    expect([over.status, over.body.error]).toEqual([400, "You can refund up to AED 21.00"]);
    const res = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: today() } });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "paid", heldFils: 0 });
    // The refund's receipt, for its voucher, names the corrected invoice.
    const voucher = (await call(w.app, "GET", `/api/receipts/${res.body.refundId}`, w.owner)).body.receipt;
    expect(voucher).toMatchObject({ amountFils: -2100, documentId: draft.id, documentNumber: draft.number });
    const c = await w.balance();
    expect([c.balanceFils, c.creditFils]).toEqual([0, 0]);
    const r = w.app.db.get<{ amount_fils: number; method: string; document_id: string; reason: string }>("SELECT * FROM receipts WHERE amount_fils < 0")!;
    expect(r).toEqual(expect.objectContaining({ amount_fils: -2100, method: "cash", document_id: draft.id, reason: `Difference on re-issue of ${inv.number}` }));
  });

  it("smaller corrected invoice: keep the difference as credit", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    await w.setLines(draft.id, [line(w.filter.id, 2, "Oil filter", 4000)]);
    const res = await w.issue(draft.id, { difference: "credit" });
    expect(res.status).toBe(200);
    expect(res.body.document.status).toBe("paid");
    const c = await w.balance();
    expect([c.balanceFils, c.creditFils, c.availableCreditFils]).toEqual([-2100, 2100, 2100]);
  });

  it("larger corrected invoice", async () => {
    const w = await world();
    const { inv } = await w.fromJob([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    expect((await w.setLines(draft.id, [line(w.filter.id, 2, "Oil filter", 6000)])).totals.grossFils).toBe(12600);
    const res = await w.issue(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "part_paid", paidFils: 10500, balanceFils: 2100, heldFils: 0 });
    expect((await w.balance()).balanceFils).toBe(2100);
  });

  it("direct invoice re-issued takes no stock twice", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    expect(await w.shelf(w.filter.id)).toBe(8);
    const draft = await w.reissue(inv.id);
    expect(await w.shelf(w.filter.id)).toBe(8);
    expect(draft.stockChanges).toEqual([]);
    expect((await w.issue(draft.id)).status).toBe(200);
    expect(await w.shelf(w.filter.id)).toBe(8);

    const inv2 = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    expect(await w.shelf(w.filter.id)).toBe(6);
    const draft2 = await w.reissue(inv2.id);
    const changed = await w.setLines(draft2.id, [line(w.filter.id, 1)]);
    expect(changed.stockChanges).toEqual([{ partId: w.filter.id, name: "Oil filter", qty: -1 }]);
    expect((await w.issue(draft2.id, { difference: "credit" })).status).toBe(200);
    expect(await w.shelf(w.filter.id)).toBe(7);
  });

  for (const via of ["job card", "direct invoice"] as const) {
    it(`only the difference moves (${via})`, async () => {
      const w = await world();
      const make = async (lines: unknown[]) => (via === "job card" ? (await w.fromJob(lines)).inv : w.invoice(lines));
      const inv = await make([line(w.filter.id, 2), line(w.pads.id, 1, "Brake pads")]);
      expect([await w.shelf(w.filter.id), await w.shelf(w.pads.id)]).toEqual([8, 5]);
      const draft = await w.reissue(inv.id);
      const changed = await w.setLines(draft.id, [line(w.filter.id, 3)]);
      expect(changed.stockChanges).toEqual([
        { partId: w.filter.id, name: "Oil filter", qty: 1 },
        { partId: w.pads.id, name: "Brake pads", qty: -1 },
      ]);
      expect((await w.issue(draft.id)).status).toBe(200);
      expect([await w.shelf(w.filter.id), await w.shelf(w.pads.id)]).toEqual([7, 6]);

      // Swapped: the filters come back, the oil goes out.
      const inv2 = await make([line(w.filter.id, 3)]);
      expect(await w.shelf(w.filter.id)).toBe(4);
      const draft2 = await w.reissue(inv2.id);
      const swapped = await w.setLines(draft2.id, [line(w.oil.id, 1, "Engine oil")]);
      expect(swapped.stockChanges).toEqual([
        { partId: w.oil.id, name: "Engine oil", qty: 1 },
        { partId: w.filter.id, name: "Oil filter", qty: -3 },
      ]);
      expect((await w.issue(draft2.id)).status).toBe(200);
      expect([await w.shelf(w.filter.id), await w.shelf(w.oil.id)]).toEqual([7, 3]);

      // Unchanged lines: nothing moves, and the books get no new stock or parts-cost entries.
      const inv3 = await make([line(w.filter.id, 2)]);
      const draft3 = await w.reissue(inv3.id);
      const stock = w.entries("source_type IN ('stock', 'cogs')");
      const moves = w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements")!.n;
      expect((await w.issue(draft3.id)).status).toBe(200);
      expect(await w.shelf(w.filter.id)).toBe(5);
      expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements")!.n).toBe(moves);
      expect(w.entries("source_type IN ('stock', 'cogs')")).toBe(stock);
    });
  }

  it("returned on the corrected invoice", async () => {
    const w = await world();
    const { inv } = await w.fromJob([line(w.filter.id, 2), line(w.pads.id, 1, "Brake pads")]);
    const draft = await w.reissue(inv.id);
    await w.setLines(draft.id, [line(w.filter.id, 2)]);
    const issued = (await w.issue(draft.id)).body.document;
    expect(await w.shelf(w.pads.id)).toBe(6);
    postPending(w.app.db);
    const e = w.app.db.get<{ id: string }>("SELECT id FROM journal_entries WHERE narration = ?", [`Brake pads returned on ${issued.number}`]);
    expect(e).toBeDefined();
    const lines = w.app.db.all<{ code: string; debit: number; credit: number }>(
      `SELECT a.code, l.debit_fils AS debit, l.credit_fils AS credit FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.code`, [e!.id]);
    expect(lines).toEqual([{ code: "1200", debit: 3000, credit: 0 }, { code: "5000", debit: 0, credit: 3000 }]);
    // The filters weren't sold twice: one parts-cost entry, for the job card's work, on the first invoice.
    expect(w.entries(`narration = 'Oil filter sold on ${issued.number}'`)).toBe(0);
  });

  it("books posted later: the job's parts cost goes to cost of parts once", async () => {
    const w = await world(false);
    const { inv } = await w.fromJob([line(w.filter.id, 2), line(w.pads.id, 1, "Brake pads")]);
    const draft = await w.reissue(inv.id);
    expect((await w.issue(draft.id)).status).toBe(200);
    for (let i = 0; i < 50 && postPending(w.app.db) > 0; i++);
    const bal = (code: string) => w.app.db.get<{ b: number }>(
      "SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS b FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code = ?", [code])!.b;
    const wip = w.app.db.get<{ code: string }>("SELECT code FROM accounts WHERE id = (SELECT account_id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source_type = 'cogs' AND l.credit_fils > 0 LIMIT 1)")!.code;
    expect([bal("5000"), bal(wip)]).toEqual([7000, 0]);
    expect(w.entries("source_type = 'cogs'")).toBe(1);
    // The trial balance still balances.
    expect(w.app.db.get<{ d: number }>("SELECT SUM(debit_fils) - SUM(credit_fils) AS d FROM journal_lines")!.d).toBe(0);
  });

  it("earlier partial credit note: the copy charges only what's still charged, and nothing moves", async () => {
    for (const returnToStock of [true, false]) {
      const w = await world();
      const inv = await w.invoice([LABOUR, line(w.filter.id, 2)]);
      const cn = await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, {
        reason: "One filter back", returnToStock, lines: [{ lineId: inv.lines[1].id, qty: 1 }, { lineId: inv.lines[0].id, qty: 1 }],
        ...(returnToStock ? {} : { noReturnLineIds: [inv.lines[1].id] }),
      });
      expect(cn.status).toBe(200);
      expect(await w.shelf(w.filter.id)).toBe(returnToStock ? 9 : 8);
      const draft = await w.reissue(inv.id);
      // The labour was credited in full: it isn't on the copy; one filter is left of two.
      expect(draft.lines.map((l: { partId: string; qty: number }) => [l.partId, l.qty])).toEqual([[w.filter.id, 1]]);
      expect(draft.stockChanges).toEqual([]);
      expect((await w.issue(draft.id)).status).toBe(200);
      expect(await w.shelf(w.filter.id)).toBe(returnToStock ? 9 : 8);
    }
  });

  it("a tyre stays fitted through the re-issue; one taken off goes back on the shelf", async () => {
    const w = await world();
    const tyre = await createPart(w.app, w.owner, { partNo: "MICH-1", name: "Michelin LTX", tracking: "dot" });
    const supplier = (await call(w.app, "POST", "/api/suppliers", w.owner, { name: "Tyre Co" })).body.supplier;
    const po = (await call(w.app, "POST", "/api/purchase-orders", w.owner, { supplierId: supplier.id, lines: [{ partId: tyre.id, description: "Tyre", qty: 2, unitCostFils: 30000 }] })).body.purchaseOrder;
    await call(w.app, "PATCH", `/api/purchase-orders/${po.id}`, w.owner, { status: "sent" });
    const got = await call(w.app, "POST", `/api/purchase-orders/${po.id}/receive`, w.owner, { supplierInvoiceNo: "T-1", lines: [{ poLineId: po.lines[0].id, qty: 2, unitCostFils: 30000, units: ["2524", "2624"] }] });
    expect(got.status).toBe(200);
    const units = async (status: string) => (await call(w.app, "GET", `/api/parts/${tyre.id}/units?status=${status}`, w.owner)).body.units as { id: string; documentNumber: string | null }[];
    const [u1, u2] = await units("in_stock");
    const tyreLine = (unitId: string) => ({ ...line(tyre.id, 1, "Michelin LTX", 40000), unitIds: [unitId] });
    const inv = await w.invoice([tyreLine(u1!.id), tyreLine(u2!.id)]);
    expect(await w.shelf(tyre.id)).toBe(0);
    const draft = await w.reissue(inv.id);
    expect(draft.lines.map((l: { unitIds: string[] }) => l.unitIds)).toEqual([[u1!.id], [u2!.id]]);
    expect((await units("fitted")).map((u) => u.documentNumber)).toEqual([inv.number, inv.number]);
    await w.setLines(draft.id, [tyreLine(u1!.id)]);
    const issued = (await w.issue(draft.id)).body.document;
    expect(await units("fitted")).toEqual([expect.objectContaining({ id: u1!.id, documentNumber: issued.number })]);
    expect((await units("in_stock")).map((u) => u.id)).toEqual([u2!.id]);
    expect(await w.shelf(tyre.id)).toBe(1);    // Sync squaring the cancelled invoice again (it still names both tyres) leaves them where the corrected one put them.
    const ownerId = w.app.db.get<{ id: string }>("SELECT id FROM users LIMIT 1")!.id;
    w.app.db.tx(() => reconcileDocumentStock(w.app.db, inv.id, ownerId));
    expect(await units("fitted")).toEqual([expect.objectContaining({ id: u1!.id, documentNumber: issued.number })]);
    expect(await w.shelf(tyre.id)).toBe(1);
  });

  it("an added part short on the shelf", async () => {
    const w = await world();
    expect((await call(w.app, "PUT", "/api/settings/inventory", w.owner, { belowZero: "block" })).status).toBe(200);
    const inv = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    await w.setLines(draft.id, [line(w.filter.id, 20)]);
    const res = await w.issue(draft.id, { difference: "credit" });
    // The same refusal as any invoice taking more than the shelf has.
    const plain = (await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.customer.id, lines: [line(w.filter.id, 20)] })).body.document;
    const other = await w.issue(plain.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(other.body.error);
    expect(await w.shelf(w.filter.id)).toBe(8);
    expect(await w.get(draft.id)).toMatchObject({ status: "draft", heldFils: 10500 });
    expect((await w.balance()).availableCreditFils).toBe(0);
  });

  it("cancelling the corrected draft frees the money", async () => {
    const w = await world();
    const { job, inv } = await w.fromJob([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    expect((await w.balance()).availableCreditFils).toBe(0);
    expect((await w.balance()).heldFor).toEqual([{ id: draft.id, number: draft.number, heldFils: 10500 }]);
    const res = await w.cancel(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.document.heldFils).toBe(0);
    expect((await w.balance()).availableCreditFils).toBe(10500);
    expect((await w.balance()).heldFor).toEqual([]);
    // The invoice it corrected names it, cancelled.
    expect((await w.get(inv.id)).reissuedAs).toEqual({ id: draft.id, number: draft.number, cancelled: true });
    expect((await w.get(job.id)).status).toBe("converted");
    expect(await w.shelf(w.filter.id)).toBe(8);
  });

  it("the cancel window says the held money becomes the customer's credit", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    const check = (await call(w.app, "GET", `/api/documents/${draft.id}/cancel-check`, w.owner)).body;
    expect(check.held).toEqual({
      heldFils: 10500, refundableFils: 10500, customerName: "Gulf Fleet LLC", walkIn: false, oldNumber: inv.number, invoiceDate: inv.docDate, lastMethod: "cash",
    });
  });

  it("a walk-in's corrected draft: cancelled only with the held money refunded, linked to the invoice it corrected", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)], w.walkIn.id);
    await w.pay(10500, "card", w.walkIn.id);
    const draft = await w.reissue(inv.id);
    const check = (await call(w.app, "GET", `/api/documents/${draft.id}/cancel-check`, w.owner)).body;
    expect(check.held).toMatchObject({ heldFils: 10500, refundableFils: 10500, customerName: "Cash", walkIn: true, lastMethod: "card" });
    const refund = (amountFils: number, date = today()) => ({ money: "refund", refund: { amountFils, method: "cash", date } });
    const left = await w.cancel(draft.id);
    expect([left.status, left.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund the AED 105.00 held for it"]);
    const part = await w.cancel(draft.id, refund(5000));
    expect([part.status, part.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund all AED 105.00"]);
    const more = await w.cancel(draft.id, refund(20000));
    expect([more.status, more.body.error]).toEqual([400, "You can refund up to AED 105.00"]);
    const future = await w.cancel(draft.id, refund(10500, dayOffset(2)));
    expect([future.status, future.body.error]).toEqual([400, "The payment date can't be in the future"]);
    const early = await w.cancel(draft.id, refund(10500, dayOffset(-1)));
    expect(early.status).toBe(400);
    const cashier = await addUser(w.app, w.owner, "advisor");
    w.app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "view", invoices: "edit", payments: "view" }, rights: [] })]);
    expect((await w.cancel(draft.id, refund(10500), cashier)).status).toBe(403);
    expect(w.app.db.get("SELECT COUNT(*) AS n FROM receipts WHERE amount_fils < 0")).toEqual({ n: 0 });
    expect((await w.get(draft.id)).cancelled).toBeNull();

    const ok = await w.cancel(draft.id, refund(10500));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.refundId).toEqual(expect.any(String));
    expect(w.app.db.get("SELECT customer_id, amount_fils, method, document_id FROM receipts WHERE id = ?", [ok.body.refundId]))
      .toEqual({ customer_id: w.walkIn.id, amount_fils: -10500, method: "cash", document_id: inv.id });
    const c = await w.balance(w.walkIn.id);
    expect([c.balanceFils, c.creditFils]).toEqual([0, 0]);
    // The invoice it corrected and its credit note show the refund; nothing more to refund on the credit note.
    expect((await w.get(inv.id)).refunds).toEqual([expect.objectContaining({ id: ok.body.refundId, amountFils: -10500 })]);
    const cnId = w.app.db.get<{ id: string }>("SELECT id FROM documents WHERE type = 'credit_note' AND source_id = ?", [inv.id])!.id;
    expect(await w.get(cnId)).toMatchObject({ refundableFils: 0, refunds: [expect.objectContaining({ id: ok.body.refundId })] });
  });

  it("a customer's corrected draft can have its held money refunded too, up to what it held", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)]);
    await w.pay(10500);
    const draft = await w.reissue(inv.id);
    const res = await w.cancel(draft.id, { money: "refund", refund: { amountFils: 4000, method: "cash", date: today() } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await w.balance()).availableCreditFils).toBe(6500);
  });

  it("a cancelled corrected draft: the invoice is re-issued again", async () => {
    const w = await world();
    const { job, inv } = await w.fromJob([line(w.filter.id, 2), line(w.pads.id, 1, "Brake pads")]);
    await w.pay(inv.totals.grossFils);
    const first = await w.reissue(inv.id);
    expect((await w.get(inv.id)).canReissue).toBe(false);
    const live = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect([live.status, live.body.error]).toEqual([400, `${inv.number} already has a corrected draft ${first.number}`]);
    expect((await w.cancel(first.id)).status).toBe(200);
    expect((await w.balance()).availableCreditFils).toBe(inv.totals.grossFils);
    expect((await w.get(inv.id)).canReissue).toBe(true);
    const cogs = w.entries("source_type = 'cogs'");
    const res = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect(res.status).toBe(200);
    const again = await w.get(res.body.id);
    // The live corrected draft is named before the cancelled one.
    expect((await w.get(inv.id)).reissuedAs).toEqual({ id: again.id, number: again.number, cancelled: false });
    expect(again).toMatchObject({ status: "draft", heldFils: 0, reissueOf: { id: inv.id }, source: { id: job.id }, stockChanges: [] });
    expect(again.lines.map((l: { partId: string; qty: number }) => [l.partId, l.qty])).toEqual([[w.filter.id, 2], [w.pads.id, 1]]);
    expect((await w.issue(again.id)).status).toBe(200);
    expect([await w.shelf(w.filter.id), await w.shelf(w.pads.id)]).toEqual([8, 5]);
    expect(w.entries("source_type = 'cogs'")).toBe(cogs);
    const done = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect([done.status, done.body.error]).toEqual([400, `${inv.number} was already re-issued as ${again.number}`]);
    expect((await w.get(inv.id)).canReissue).toBe(false);
  });

  it("re-issued again: the copy charges what the invoice still charged before its cancel", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, line(w.filter.id, 2)]);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "One back", returnToStock: true, lines: [{ lineId: inv.lines[1].id, qty: 1 }] })).status).toBe(200);
    const first = await w.reissue(inv.id);
    expect((await w.cancel(first.id)).status).toBe(200);
    const res = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect(res.status).toBe(200);
    const again = await w.get(res.body.id);
    // The live corrected draft is named before the cancelled one.
    expect((await w.get(inv.id)).reissuedAs).toEqual({ id: again.id, number: again.number, cancelled: false });
    expect(again.lines.map((l: { kind: string; qty: number }) => [l.kind, l.qty])).toEqual([["labour", 1], ["part", 1]]);
    expect(again.stockChanges).toEqual([]);
    expect((await w.issue(again.id)).status).toBe(200);
    expect(await w.shelf(w.filter.id)).toBe(9);
  });

  it("an invoice cancelled with its parts back on the shelf, re-issued later, takes them again", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)]);
    expect((await w.cancel(inv.id)).status).toBe(200);
    expect(await w.shelf(w.filter.id)).toBe(10);
    const res = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect(res.status).toBe(200);
    expect((await w.get(res.body.id)).stockChanges).toEqual([{ partId: w.filter.id, name: "Oil filter", qty: 2 }]);
    expect((await w.issue(res.body.id)).status).toBe(200);
    expect(await w.shelf(w.filter.id)).toBe(8);
  });

  it("re-issuing again: only a cancelled issued invoice, and it needs invoices.edit", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    const open = await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {});
    expect([open.status, open.body.error]).toEqual([400, `${inv.number} isn't cancelled: cancel it and re-issue`]);
    expect((await w.get(inv.id)).canReissue).toBe(false);
    const d = (await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.customer.id, lines: [LABOUR] })).body.document;
    expect((await w.cancel(d.id)).status).toBe(200);
    expect((await call(w.app, "POST", `/api/documents/${d.id}/reissue`, w.owner, {})).status).toBe(400);
    expect((await w.cancel(inv.id, { money: "credit" })).status).toBe(200);
    const clerk = await addUser(w.app, w.owner, "advisor");
    w.app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "view", invoices: "view", payments: "view" }, rights: ["credit_notes.issue"] })]);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, clerk, {})).status).toBe(403);
    expect((await call(w.app, "GET", `/api/documents/${inv.id}`, clerk)).body.document.canReissue).toBe(false);
    expect((await w.get(inv.id)).canReissue).toBe(true);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/reissue`, w.owner, {})).status).toBe(200);
  });

  it("re-issue needs invoices.edit", async () => {
    const w = await world();
    const clerk = await addUser(w.app, w.owner, "advisor");
    w.app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "view", invoices: "view", payments: "view" }, rights: ["credit_notes.issue"] })]);
    const inv = await w.invoice([LABOUR]);
    await w.pay(inv.totals.grossFils);
    expect((await w.cancel(inv.id, { money: "reissue" }, clerk)).status).toBe(403);
    expect((await w.get(inv.id)).cancelled).toBeNull();
    expect((await w.cancel(inv.id, { money: "credit" }, clerk)).status).toBe(200);
  });

  it("an unpaid invoice can be re-issued: nothing held", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, line(w.filter.id, 1)]);
    const res = await w.cancel(inv.id, { money: "reissue", noReturnLineIds: ["ignored"] });
    expect(res.status).toBe(200);
    const draft = await w.get(res.body.correctedId);
    expect(draft.heldFils).toBe(0);
    expect(draft.lines).toHaveLength(2);
    expect(await w.shelf(w.filter.id)).toBe(9);
    const issued = await w.issue(draft.id);
    expect(issued.status).toBe(200);
    expect(issued.body.document.status).toBe("issued");
    expect(await w.shelf(w.filter.id)).toBe(9);
  });

  it("the discount, LPO and notes go with the copy", async () => {
    const w = await world();
    const d = (await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.customer.id, notes: "Check the brakes", lines: [LABOUR] })).body.document;
    expect((await call(w.app, "PUT", `/api/documents/${d.id}/discount`, w.owner, { kind: "amount", value: 1000 })).status).toBe(200);
    const inv = (await w.issue(d.id, { lpoNumber: "LPO-7" })).body.document;
    const draft = await w.reissue(inv.id);
    expect(draft).toMatchObject({ notes: "Check the brakes", lpoNumber: "LPO-7", discount: { kind: "amount", value: 1000 } });
    expect(draft.totals.grossFils).toBe(inv.totals.grossFils);
  });

  it("a once-per-customer promo code goes with the copy and still applies when it's issued", async () => {
    const w = await world();
    expect((await call(w.app, "POST", "/api/promo-codes", w.owner, { code: "TEN", kind: "percent", value: 10, appliesTo: "all", oncePerCustomer: true, maxUses: 1, active: true })).status).toBe(200);
    const d = (await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.customer.id, lines: [LABOUR] })).body.document;
    expect((await call(w.app, "POST", `/api/documents/${d.id}/promo`, w.owner, { code: "TEN" })).status).toBe(200);
    const inv = (await w.issue(d.id)).body.document;
    await w.pay(inv.totals.grossFils);
    const draft = await w.reissue(inv.id);
    expect(draft.promo).toMatchObject({ code: "TEN" });
    expect(draft.totals.grossFils).toBe(inv.totals.grossFils);
    const res = await w.issue(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.document.status).toBe("paid");
  });

  it("opening balance still owed: only the credit left after it is held", async () => {
    const w = await world();
    const customer = (await call(w.app, "POST", "/api/customers", w.owner, { name: "Ahmed", openingBalanceFils: 10000, openingBalanceDate: "2020-01-01" })).body.customer;
    const inv = await w.invoice([{ ...LABOUR, unitPriceFils: 15000 }], customer.id);
    expect(inv.totals.grossFils).toBe(15750);
    expect((await call(w.app, "POST", "/api/receipts", w.owner, { customerId: customer.id, amountFils: 15750, method: "cash", allocations: [{ documentId: inv.id, amountFils: 15750 }] })).status).toBe(200);
    const draft = await w.reissue(inv.id);
    expect(draft.heldFils).toBe(5750);
    expect((await w.balance(customer.id)).availableCreditFils).toBe(0);
    const issued = (await w.issue(draft.id)).body.document;
    expect(issued).toMatchObject({ status: "part_paid", paidFils: 5750, heldFils: 0 });
    expect((await w.balance(customer.id)).balanceFils).toBe(25750 - 15750);
  });

  it("walk-in difference: refund it all, and refunding needs payments.record", async () => {
    const w = await world();
    const inv = await w.invoice([line(w.filter.id, 2)], w.walkIn.id);
    await w.pay(10500, "cash", w.walkIn.id);
    const draft = await w.reissue(inv.id);
    await w.setLines(draft.id, [line(w.filter.id, 2, "Oil filter", 4000)]);
    const credit = await w.issue(draft.id, { difference: "credit" });
    expect([credit.status, credit.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund the AED 21.00"]);
    const part = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 1000, method: "cash", date: today() } });
    expect([part.status, part.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund all AED 21.00"]);
    const missing = await w.issue(draft.id, { difference: "refund" });
    expect([missing.status, missing.body.error]).toEqual([400, "Enter the refund amount, method and date"]);
    const future = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: dayOffset(2) } });
    expect([future.status, future.body.error]).toEqual([400, "The payment date can't be in the future"]);
    const early = await w.issue(draft.id, { date: today(), difference: "refund", refund: { amountFils: 2100, method: "cash", date: dayOffset(-1) } });
    expect(early.status).toBe(400);
    const cashier = await addUser(w.app, w.owner, "advisor");
    w.app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "view", invoices: "edit", payments: "view" }, rights: ["invoices.issue"] })]);
    expect((await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: today() } }, cashier)).status).toBe(403);
    expect((await w.get(draft.id)).status).toBe("draft");
    const ok = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: today() } });
    expect(ok.status).toBe(200);
    const c = await w.balance(w.walkIn.id);
    expect([c.balanceFils, c.creditFils]).toEqual([0, 0]);
  });

  it("nothing still charged: no corrected draft, and no number taken for one", async () => {
    const kinds: string[] = [];
    let seq = 0;
    const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
    const owner = await setUp(app);
    try {
      const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
      const made = async () => {
        const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LABOUR] })).body.document;
        const inv = (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
        expect((await call(app, "POST", `/api/documents/${inv.id}/credit-notes`, owner, { reason: "All of it" })).status).toBe(200);
        return inv as { id: string; number: string };
      };
      const count = () => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE reissue_of IS NOT NULL")!.n;
      // Cancel and re-issue an invoice already credited in full.
      const a = await made();
      let before = kinds.length;
      const res = await call(app, "POST", `/api/documents/${a.id}/cancel`, owner, { remark: "x", money: "reissue" });
      expect([res.status, res.body.error]).toEqual([400, `Everything on ${a.number} has already been credited: there's nothing to re-issue`]);
      expect(kinds.length).toBe(before);
      expect((await call(app, "GET", `/api/documents/${a.id}`, owner)).body.document.cancelled).toBeNull();
      // Re-issue again a cancelled one that was credited in full before its cancel.
      const b = await made();
      expect((await call(app, "POST", `/api/documents/${b.id}/cancel`, owner, { remark: "x" })).status).toBe(200);
      expect((await call(app, "GET", `/api/documents/${b.id}`, owner)).body.document.canReissue).toBe(false);
      before = kinds.length;
      const again = await call(app, "POST", `/api/documents/${b.id}/reissue`, owner, {});
      expect([again.status, again.body.error]).toEqual([400, `Everything on ${b.number} has already been credited: there's nothing to re-issue`]);
      expect(kinds.length).toBe(before);
      expect(count()).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("a difference refund's receipt number isn't taken for an issue that's refused", async () => {
    const kinds: string[] = [];
    let seq = 0;
    const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
    const owner = await setUp(app);
    try {
      expect((await call(app, "PUT", "/api/settings/inventory", owner, { belowZero: "block" })).status).toBe(200);
      const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
      const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 3, unitCostFils: 2000 });
      const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LABOUR] })).body.document;
      const inv = (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
      await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: inv.totals.grossFils, method: "cash" });
      const draftId = (await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "x", money: "reissue" })).body.correctedId;
      const refund = { difference: "refund", refund: { amountFils: 10500 - 2100, method: "cash", date: today() } };
      const before = kinds.length;
      // More filters than the shelf has: refused before the receipt number is asked for.
      expect((await call(app, "PUT", `/api/documents/${draftId}/lines`, owner, { lines: [line(filter.id, 4, "Oil filter", 500)] })).status).toBe(200);
      expect((await call(app, "POST", `/api/documents/${draftId}/issue`, owner, { ...refund, refund: { ...refund.refund, amountFils: 10500 - 2100 } })).status).toBe(409);
      // Dated in the future: refused before too.
      expect((await call(app, "PUT", `/api/documents/${draftId}/lines`, owner, { lines: [line(filter.id, 1, "Oil filter", 2000)] })).status).toBe(200);
      expect((await call(app, "POST", `/api/documents/${draftId}/issue`, owner, { ...refund, date: dayOffset(2) })).status).toBe(400);
      expect(kinds.length).toBe(before);
      expect((await call(app, "POST", `/api/documents/${draftId}/issue`, owner, refund)).status).toBe(200);
      expect(kinds.slice(before)).toEqual(["receipt"]);
    } finally {
      await app.close();
    }
  });

  it("a linked PC reserves the draft's number with the credit note's, and a receipt only for a difference refund", async () => {
    const kinds: string[] = [];
    let seq = 0;
    const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
    const owner = await setUp(app);
    try {
      const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
      const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LABOUR] })).body.document;
      const inv = (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
      await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: inv.totals.grossFils, method: "cash" });
      let before = kinds.length;
      const res = await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "x", money: "reissue" });
      expect(res.status).toBe(200);
      expect(kinds.slice(before).sort()).toEqual(["credit_note", "invoice"]);
      const draftId = res.body.correctedId;
      expect((await call(app, "PUT", `/api/documents/${draftId}/lines`, owner, { lines: [{ ...LABOUR, unitPriceFils: 8000 }] })).status).toBe(200);
      before = kinds.length;
      expect((await call(app, "POST", `/api/documents/${draftId}/issue`, owner, {})).status).toBe(400);
      expect(kinds.length).toBe(before);
      expect((await call(app, "POST", `/api/documents/${draftId}/issue`, owner, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: today() } })).status).toBe(200);
      expect(kinds.slice(before)).toEqual(["receipt"]);
    } finally {
      await app.close();
    }
  });
});
