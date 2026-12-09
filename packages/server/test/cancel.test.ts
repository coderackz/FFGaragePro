import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS as A } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { addUser, approveJob, call, createPart, makeApp, onHand, orderRequest, setUp, type App } from "./helpers";

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const part = (partId: string, qty: number, extra: Record<string, unknown> = {}) =>
  ({ kind: "part", partId, description: "Part", qty, unitPriceFils: 5000, discountPct: 0, ...extra });

/** A garage that posts its books from today, with an Owner, an Advisor, a Cashier and two parts on the shelf. */
async function world() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: dubaiDate(new Date().toISOString()) })).status).toBe(200);
  const advisor = await addUser(app, owner, "advisor");
  const cashier = await addUser(app, owner, "cashier");
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC" })).body.customer;
  const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 5, unitCostFils: 2000 });
  const pads = await createPart(app, owner, { partNo: "BP-1", name: "Brake pads" }, { qty: 5, unitCostFils: 3000 });
  const doc = async (type: string, lines: unknown[], token = owner) => {
    const r = await call(app, "POST", "/api/documents", token, { type, customerId: customer.id, lines });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.document;
  };
  const get = async (id: string, token = owner) => (await call(app, "GET", `/api/documents/${id}`, token)).body.document;
  const cancel = (id: string, body: Record<string, unknown> = {}, token = owner) =>
    call(app, "POST", `/api/documents/${id}/cancel`, token, { remark: "Customer declined", ...body });
  const check = async (id: string, token = owner) => (await call(app, "GET", `/api/documents/${id}/cancel-check`, token)).body;
  const step = async (id: string, s: string) => {
    const r = await call(app, "POST", `/api/documents/${id}/step`, owner, { step: s });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.document;
  };
  const movements = (docId: string) => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements WHERE document_id = ?", [docId])!.n;
  return { app, owner, advisor, cashier, customer, filter, pads, doc, get, cancel, check, step, movements, stock: (id: string) => onHand(app, owner, id) };
}

/** What a job's work in progress stands at in the books. */
const wip = (app: App, jobId: string) =>
  app.db.get<{ n: number }>("SELECT COALESCE(SUM(debit_fils - credit_fils), 0) AS n FROM journal_lines WHERE account_id = ? AND document_id = ?", [A.wip.id, jobId])!.n;

describe("cancelling a document", () => {
  it("cancels an estimate with a remark", async () => {
    const w = await world();
    const est = await w.doc("estimate", [LABOUR]);
    const res = await w.cancel(est.id);
    expect(res.status).toBe(200);
    expect(res.body.document.status).toBe("draft");
    expect(res.body.document.cancelled).toMatchObject({ byName: "Owner One", remark: "Customer declined" });
    expect(res.body.document.cancelled.at).toEqual(expect.any(String));
    expect(res.body.document.editable).toBe(false);
    expect((await w.get(est.id)).cancelled.remark).toBe("Customer declined");
    const audit = w.app.db.get<{ after: string }>("SELECT after FROM audit_log WHERE action = 'document.cancel' AND entity_id = ?", [est.id])!;
    expect(JSON.parse(audit.after)).toEqual({ number: est.number, from: "draft", remark: "Customer declined", kept: 0, returned: 0 });
    // A live document isn't marked.
    expect((await w.doc("estimate", [LABOUR])).cancelled).toBeNull();
  });

  it("blank remark is refused", async () => {
    const w = await world();
    const est = await w.doc("estimate", [LABOUR]);
    const res = await w.cancel(est.id, { remark: "   " });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Say why it's being cancelled");
    expect((await w.get(est.id)).cancelled).toBeNull();
    // More kept lines than a document can have is refused too.
    expect((await w.cancel(est.id, { keepLineIds: Array.from({ length: 501 }, (_, i) => `line-${i}`) })).status).toBe(400);
    expect((await w.get(est.id)).cancelled).toBeNull();
  });

  it("cancel twice is refused and stock moves once", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [part(w.filter.id, 2)]);
    await approveJob(w.app, w.owner, job.id);
    expect(await w.stock(w.filter.id)).toBe(3);
    expect((await w.cancel(job.id)).status).toBe(200);
    const moved = w.movements(job.id);
    const again = await w.cancel(job.id);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: `${job.number} was already cancelled`, code: "cancelled" });
    expect(w.movements(job.id)).toBe(moved);
    expect(await w.stock(w.filter.id)).toBe(5);
  });

  it("approved job card returns every part", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [LABOUR, part(w.filter.id, 2), part(w.pads.id, 1)]);
    await approveJob(w.app, w.owner, job.id);
    expect([await w.stock(w.filter.id), await w.stock(w.pads.id)]).toEqual([3, 4]);
    // Approved: everything goes back, so the window lists no parts to tick.
    expect((await w.check(job.id)).parts).toEqual([]);
    const res = await w.cancel(job.id, { keepLineIds: [job.lines[1].id] });
    expect(res.status).toBe(200);
    expect([await w.stock(w.filter.id), await w.stock(w.pads.id)]).toEqual([5, 5]);
    postPending(w.app.db);
    expect(wip(w.app, job.id)).toBe(0);
    expect(w.app.db.get("SELECT 1 FROM journal_entries WHERE source_type = 'job_cancel'")).toBeUndefined();
    const audit = w.app.db.get<{ after: string }>("SELECT after FROM audit_log WHERE action = 'document.cancel'")!;
    expect(JSON.parse(audit.after)).toMatchObject({ from: "approved", kept: 0, returned: 2 });
  });

  it("in-progress job card keeps unticked parts", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [LABOUR, part(w.filter.id, 1, { description: "Oil filter" }), part(w.pads.id, 2, { description: "Brake pads" })]);
    await approveJob(w.app, w.owner, job.id);
    await w.step(job.id, "start");
    const [, a, b] = job.lines;
    const check = await w.check(job.id);
    expect(check).toMatchObject({ allowed: true, reason: null, needs: "jobs.edit", ordered: [], requestsToCancel: 0, creditNote: null, writeOff: { fils: 0, bought: [] } });
    expect(check.parts).toEqual([{ lineId: a.id, description: "Oil filter", qty: 1 }, { lineId: b.id, description: "Brake pads", qty: 2 }]);
    // A line that isn't one of the job's parts can't be kept.
    expect((await w.cancel(job.id, { keepLineIds: [job.lines[0].id] })).status).toBe(400);
    expect((await w.cancel(job.id, { keepLineIds: ["nope"] })).status).toBe(400);
    const res = await w.cancel(job.id, { keepLineIds: [a.id] });
    expect(res.status).toBe(200);
    expect(res.body.document.status).toBe("in_progress");
    expect(await w.stock(w.filter.id)).toBe(4);
    expect(await w.stock(w.pads.id)).toBe(5);
    postPending(w.app.db);
    const lines = w.app.db.all<{ account_id: string; debit_fils: number; credit_fils: number; document_id: string | null }>(
      `SELECT l.account_id, l.debit_fils, l.credit_fils, l.document_id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.source_type = 'job_cancel' AND e.source_id = ? ORDER BY l.position`, [job.id],
    );
    expect(lines).toEqual([
      { account_id: A.stock_adjustments.id, debit_fils: 2000, credit_fils: 0, document_id: null },
      { account_id: A.wip.id, debit_fils: 0, credit_fils: 2000, document_id: job.id },
    ]);
    expect(wip(w.app, job.id)).toBe(0);
    // Posting again posts nothing more.
    postPending(w.app.db);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'job_cancel'")!.n).toBe(1);
  });

  it("kept tracked unit stays fitted, returned one is freed", async () => {
    const w = await world();
    const tyre = await createPart(w.app, w.owner, { partNo: "MICH-1", name: "Michelin LTX", tracking: "dot" });
    const supplier = (await call(w.app, "POST", "/api/suppliers", w.owner, { name: "Tyre Co" })).body.supplier;
    const po = (await call(w.app, "POST", "/api/purchase-orders", w.owner, { supplierId: supplier.id, lines: [{ partId: tyre.id, description: "Tyre", qty: 2, unitCostFils: 30000 }] })).body.purchaseOrder;
    await call(w.app, "PATCH", `/api/purchase-orders/${po.id}`, w.owner, { status: "sent" });
    const got = await call(w.app, "POST", `/api/purchase-orders/${po.id}/receive`, w.owner, { supplierInvoiceNo: "T-1", lines: [{ poLineId: po.lines[0].id, qty: 2, unitCostFils: 30000, units: ["2524", "2624"] }] });
    expect(got.status).toBe(200);
    const units = async (status: string) => (await call(w.app, "GET", `/api/parts/${tyre.id}/units?status=${status}`, w.owner)).body.units as { id: string; documentNumber: string | null }[];
    const [u1, u2] = await units("in_stock");
    const job = await w.doc("jobcard", [part(tyre.id, 1, { unitIds: [u1!.id] }), part(tyre.id, 1, { unitIds: [u2!.id] })]);
    await approveJob(w.app, w.owner, job.id);
    await w.step(job.id, "start");
    expect((await w.cancel(job.id, { keepLineIds: [job.lines[0].id] })).status).toBe(200);
    expect(await units("fitted")).toEqual([expect.objectContaining({ id: u1!.id, documentNumber: job.number })]);
    expect((await units("in_stock")).map((u) => u.id)).toEqual([u2!.id]);
    expect(await w.stock(tyre.id)).toBe(1);
  });

  it("open requests for the job are cancelled, ordered POs are only listed", async () => {
    const w = await world();
    const vendor = (await call(w.app, "POST", "/api/suppliers", w.owner, { name: "Gulf Parts" })).body.supplier;
    const job = await w.doc("jobcard", [
      { kind: "part", description: "Front brake pads", qty: 1, unitPriceFils: 30000, discountPct: 0 },
      { kind: "part", description: "Rear rotor", qty: 2, unitPriceFils: 20000, discountPct: 0 },
    ]);
    const request = async (position: number) => {
      const r = await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position, qty: position + 1 });
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    };
    const requestOf = () => w.app.db.get<{ id: string }>("SELECT id FROM purchase_orders WHERE supplier_id IS NULL AND status = 'draft' AND job_document_id = ?", [job.id]);
    await request(0);
    const ordered = await orderRequest(w.app, w.owner, requestOf()!.id, vendor.id, 12000);
    await request(1);
    const open = requestOf()!;
    const check = await w.check(job.id);
    expect(check.ordered).toEqual([{ poNumber: ordered.number, supplier: "Gulf Parts", description: "Front brake pads", qty: 1 }]);
    expect(check.requestsToCancel).toBe(1);
    expect((await w.cancel(job.id)).status).toBe(200);
    expect(w.app.db.get("SELECT status FROM purchase_orders WHERE id = ?", [open.id])).toEqual({ status: "cancelled" });
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM po_lines WHERE po_id = ?", [open.id])!.n).toBe(0);
    const after = (await call(w.app, "GET", `/api/purchase-orders/${ordered.id}`, w.owner)).body.purchaseOrder;
    expect(after).toMatchObject({ status: ordered.status, lines: [expect.objectContaining({ description: "Front brake pads", qty: 1 })] });
    expect((await w.check(job.id)).requestsToCancel).toBe(0);
  });

  it("a request shared with other parts keeps them", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [{ kind: "part", description: "Wiper", qty: 1, unitPriceFils: 3000, discountPct: 0 }]);
    const other = await w.doc("jobcard", [{ kind: "part", description: "Bulb", qty: 1, unitPriceFils: 3000, discountPct: 0 }]);
    expect((await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position: 0, qty: 1 })).status).toBe(200);
    expect((await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: other.id, position: 0, qty: 1 })).status).toBe(200);
    // The other job's part, moved onto this job's request (as an older request could hold).
    const req = w.app.db.get<{ id: string }>("SELECT id FROM purchase_orders WHERE job_document_id = ?", [job.id])!;
    w.app.db.run("UPDATE po_lines SET po_id = ? WHERE job_document_id = ?", [req.id, other.id]);
    expect((await w.cancel(job.id)).status).toBe(200);
    expect(w.app.db.get("SELECT status FROM purchase_orders WHERE id = ?", [req.id])).toEqual({ status: "draft" });
    expect(w.app.db.all("SELECT description FROM po_lines WHERE po_id = ?", [req.id])).toEqual([{ description: "Bulb" }]);
  });

  it("parts bought for the job are shown as written off before cancelling, and the books write them off", async () => {
    const w = await world();
    const vendor = (await call(w.app, "POST", "/api/suppliers", w.owner, { name: "Gulf Parts" })).body.supplier;
    const job = await w.doc("jobcard", [
      { kind: "part", description: "Front brake pads", qty: 2, unitPriceFils: 30000, discountPct: 0 },
      part(w.filter.id, 1, { description: "Oil filter" }),
    ]);
    await approveJob(w.app, w.owner, job.id);
    expect((await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position: 0, qty: 2 })).status).toBe(200);
    const req = w.app.db.get<{ id: string }>("SELECT id FROM purchase_orders WHERE job_document_id = ?", [job.id])!;
    const po = await orderRequest(w.app, w.owner, req.id, vendor.id, 12000);
    expect((await w.check(job.id)).writeOff).toEqual({ fils: 0, bought: [] });
    await call(w.app, "PATCH", `/api/purchase-orders/${po.id}`, w.owner, { status: "sent" });
    const got = await call(w.app, "POST", `/api/purchase-orders/${po.id}/receive`, w.owner, { supplierInvoiceNo: "GP-1", vatFils: 1200, lines: [{ poLineId: po.lines[0].id, qty: 2, unitCostFils: 12000 }] });
    expect(got.status).toBe(200);
    // The shelf part goes back; the pads bought for this job can't, so their cost is written off.
    expect((await w.check(job.id)).writeOff).toEqual({ fils: 24000, bought: [{ description: "Front brake pads", qty: 2 }] });
    expect((await w.check((await w.doc("estimate", [LABOUR])).id)).writeOff).toBeNull();
    expect((await w.cancel(job.id)).status).toBe(200);
    expect(await w.stock(w.filter.id)).toBe(5);
    postPending(w.app.db);
    const written = w.app.db.get<{ n: number }>(
      `SELECT SUM(l.debit_fils) AS n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.source_type = 'job_cancel' AND e.source_id = ? AND l.account_id = ?`, [job.id, A.stock_adjustments.id],
    )!.n;
    expect(written).toBe(24000);
    expect(wip(w.app, job.id)).toBe(0);
  });

  it("converted job card and completed job card can't be cancelled", async () => {
    const w = await world();
    const done = await w.doc("jobcard", [LABOUR]);
    await approveJob(w.app, w.owner, done.id);
    for (const s of ["start", "ready_for_qc", "qc_passed"]) await w.step(done.id, s);
    const completed = await w.cancel(done.id);
    expect(completed.status).toBe(409);
    expect(completed.body.error).toBe(`${done.number} is Completed — cancel the newer record instead`);
    expect(await w.check(done.id)).toMatchObject({ allowed: false, reason: `${done.number} is Completed — cancel the newer record instead` });
    expect((await call(w.app, "POST", `/api/documents/${done.id}/convert`, w.owner, {})).status).toBe(200);
    const converted = await w.cancel(done.id);
    expect(converted.status).toBe(409);
    expect(converted.body.error).toBe(`${done.number} is Converted — cancel its invoice instead`);
    expect((await w.get(done.id)).cancelled).toBeNull();
  });

  it("credit note can't be cancelled", async () => {
    const w = await world();
    const inv = await w.doc("invoice", [LABOUR]);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/issue`, w.owner, {})).status).toBe(200);
    const cn = (await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Wrong car", returnToStock: false })).body.document;
    const res = await w.cancel(cn.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("A credit note can't be cancelled");
    expect((await w.check(cn.id)).allowed).toBe(false);
    // An issued invoice is credited instead: its cancel needs the credit note right.
    expect(await w.check(inv.id)).toMatchObject({ needs: "credit_notes.issue", creditNote: { creditFils: 0, paidFils: 0, leavesCreditFils: 0 }, writeOff: null });
  });

  it("cancelled document is read-only", async () => {
    const w = await world();
    const est = await w.doc("estimate", [LABOUR]);
    const job = await w.doc("jobcard", [LABOUR]);
    const inv = await w.doc("invoice", [LABOUR]);
    for (const d of [est, job, inv]) expect((await w.cancel(d.id)).status).toBe(200);
    const refused = async (method: string, url: string, body: unknown = {}) => {
      const r = await call(w.app, method, url, w.owner, body);
      expect([url, r.status, r.body.code]).toEqual([url, 409, "cancelled"]);
    };
    await refused("PATCH", `/api/documents/${est.id}`, { notes: "x" });
    await refused("PUT", `/api/documents/${est.id}/lines`, { lines: [LABOUR] });
    await refused("POST", `/api/documents/${est.id}/approve`, { via: "in_person", byName: "Customer", declined: [] });
    await refused("POST", `/api/documents/${est.id}/convert`);
    await refused("POST", `/api/documents/${est.id}/revise`);
    await refused("POST", `/api/documents/${est.id}/signing-link`);
    await refused("POST", `/api/documents/${job.id}/step`, { step: "start" });
    await refused("POST", `/api/documents/${job.id}/approve`, { via: "in_person", byName: "Customer", declined: [] });
    await refused("POST", `/api/documents/${job.id}/estimate`);
    await refused("PUT", `/api/documents/${job.id}/lines`, { lines: [LABOUR] });
    await refused("POST", `/api/documents/${inv.id}/issue`);
    await refused("PUT", `/api/documents/${inv.id}/discount`, { kind: "percent", value: 5 });
    await refused("DELETE", `/api/documents/${inv.id}/discount`, undefined);
    await refused("POST", `/api/documents/${inv.id}/promo`, { code: "X" });
    await refused("DELETE", `/api/documents/${inv.id}/promo`, undefined);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/prints`, w.owner, {})).status).toBe(200);
    // Nothing is numbered for a refused convert.
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'jobcard'")!.n).toBe(1);
  });

  it("draft invoice from a job card: cancelling it puts the job card back to completed and it can be invoiced again", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [LABOUR, part(w.filter.id, 1)]);
    await approveJob(w.app, w.owner, job.id);
    for (const s of ["start", "ready_for_qc", "qc_passed"]) await w.step(job.id, s);
    const inv = (await call(w.app, "POST", `/api/documents/${job.id}/convert`, w.owner, {})).body.document;
    expect((await w.get(job.id)).status).toBe("converted");
    expect((await w.check(inv.id)).linked).toBe(`${job.number} goes back to Completed`);
    expect((await w.cancel(inv.id)).status).toBe(200);
    const back = await w.get(job.id);
    expect(back.status).toBe("completed");
    expect(back.derived).toBeNull();
    // The parts stay on the job card (taken once).
    expect(await w.stock(w.filter.id)).toBe(4);
    const again = await call(w.app, "POST", `/api/documents/${job.id}/convert`, w.owner, {});
    expect(again.status).toBe(200);
    expect(again.body.document.id).not.toBe(inv.id);
    expect((await w.get(job.id)).derived.id).toBe(again.body.document.id);
    expect((await call(w.app, "POST", `/api/documents/${again.body.document.id}/issue`, w.owner, {})).status).toBe(200);
    expect(await w.stock(w.filter.id)).toBe(4);
  });

  it("estimate↔job card pair shows the note", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [LABOUR]);
    const est = (await call(w.app, "POST", `/api/documents/${job.id}/estimate`, w.owner, {})).body.document;
    expect((await w.get(job.id)).linkedCancelled).toBeNull();
    expect((await w.check(est.id)).linked).toBe(`${job.number} isn't cancelled with it`);
    expect((await w.cancel(est.id)).status).toBe(200);
    expect((await w.get(job.id)).linkedCancelled).toBe("Its estimate was cancelled");
    expect((await w.get(est.id)).linkedCancelled).toBeNull();
    // The job card is approved on its own now, and a new estimate can be made for it.
    expect((await call(w.app, "POST", `/api/documents/${job.id}/estimate`, w.owner, {})).body.document.id).not.toBe(est.id);
    expect((await w.get(job.id)).linkedCancelled).toBeNull();

    // The other way: an estimate converted into a job card that is cancelled.
    const e2 = await w.doc("estimate", [LABOUR]);
    const j2 = (await call(w.app, "POST", `/api/documents/${e2.id}/convert`, w.owner, {})).body.document;
    expect((await w.cancel(j2.id)).status).toBe(200);
    expect((await w.get(e2.id)).linkedCancelled).toBe("Its job card was cancelled");
  });

  it("an approval of an estimate doesn't reach its cancelled job card", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [part(w.filter.id, 1)]);
    const est = (await call(w.app, "POST", `/api/documents/${job.id}/estimate`, w.owner, {})).body.document;
    expect((await w.cancel(job.id)).status).toBe(200);
    expect((await call(w.app, "POST", `/api/documents/${est.id}/approve`, w.owner, { via: "in_person", byName: "Customer", declined: [] })).status).toBe(200);
    expect((await w.get(job.id)).status).toBe("open");
    expect(await w.stock(w.filter.id)).toBe(5);
  });

  it("signing link on a cancelled estimate", async () => {
    const w = await world();
    const est = await w.doc("estimate", [LABOUR]);
    const { token } = (await call(w.app, "POST", `/api/documents/${est.id}/signing-link`, w.owner, {})).body;
    expect((await call(w.app, "GET", `/api/public/sign/${token}`)).status).toBe(200);
    expect((await w.cancel(est.id)).status).toBe(200);
    const view = await call(w.app, "GET", `/api/public/sign/${token}`);
    expect([view.status, view.body.error]).toEqual([410, "This estimate was cancelled"]);
    const sign = await call(w.app, "POST", `/api/public/sign/${token}`, undefined, {
      name: "Ahmed Ali", signature: `data:image/png;base64,${"iVBORw0KGgo".repeat(10)}`, declined: [], agree: true,
    });
    expect([sign.status, sign.body.error]).toEqual([410, "This estimate was cancelled"]);
  });

  it("rights: jobs.edit cancels job cards, invoices.edit draft invoices", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [LABOUR], w.advisor);
    const inv = await w.doc("invoice", [LABOUR]);
    expect((await w.cancel(job.id, {}, w.cashier)).status).toBe(403);
    expect((await call(w.app, "GET", `/api/documents/${job.id}/cancel-check`, w.cashier)).body).toMatchObject({ allowed: false, needs: "jobs.edit" });
    expect((await w.cancel(job.id, {}, w.advisor)).status).toBe(200);
    // A role that edits job cards but only views invoices.
    const role = (await call(w.app, "POST", "/api/roles", w.owner, { name: "Workshop", permissions: { areas: { jobs: "edit", invoices: "view" }, rights: [] }, maxDiscountPct: 0 })).body.role;
    const workshop = await addUser(w.app, w.owner, role.id, "workshop");
    expect((await w.cancel(inv.id, {}, workshop)).status).toBe(403);
    expect(await w.check(inv.id, workshop)).toMatchObject({ allowed: false, needs: "invoices.edit" });
    expect((await w.cancel(inv.id, {}, w.advisor)).status).toBe(200);
    // Someone who can't see a document type learns nothing about it.
    const hr = await addUser(w.app, w.owner, "hr_manager", "hrmanager");
    expect((await call(w.app, "GET", `/api/documents/${job.id}/cancel-check`, hr)).status).toBe(403);
  });
});
