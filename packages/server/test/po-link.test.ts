import { describe, expect, it } from "vitest";
import { addUser, approveJob, call, createPart, makeApp, onHand, orderRequest, setUp } from "./helpers";

async function world() {
  const app = await makeApp();
  const owner = await setUp(app);
  const advisor = await addUser(app, owner, "advisor");
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed", phone: "050" })).body.customer;
  const vehicle = (await call(app, "POST", "/api/vehicles", owner, { customerId: customer.id, plate: "D 12345", make: "Toyota", model: "Land Cruiser", year: 2019 })).body.vehicle;
  const jobCard = async (lines: unknown[]) =>
    (await call(app, "POST", "/api/documents", owner, { type: "jobcard", customerId: customer.id, vehicleId: vehicle.id, lines })).body.document;
  const vendor = async (name: string) => (await call(app, "POST", "/api/suppliers", owner, { name })).body.supplier;
  return { app, owner, advisor, jobCard, vendor };
}

const TYPED = { kind: "part", description: "Brake pad front", qty: 2, unitPriceFils: 30000, discountPct: 0 };

async function setup() {
  const w = await world();
  const gulf = await w.vendor("Gulf Parts");
  /** A sent order with typed (unlinked) lines. */
  const typedPo = async (lines: { description: string; qty: number }[]) => {
    const po = (await call(w.app, "POST", "/api/purchase-orders", w.owner, {
      supplierId: gulf.id, lines: lines.map((l) => ({ partId: null, unitCostFils: 1000, ...l })),
    })).body.purchaseOrder;
    return (await call(w.app, "PATCH", `/api/purchase-orders/${po.id}`, w.owner, { status: "sent" })).body.purchaseOrder;
  };
  const link = (poId: string, lineId: string, partId: string, token = w.owner) =>
    call(w.app, "POST", `/api/purchase-orders/${poId}/lines/${lineId}/link`, token, { partId });
  const receive = (poId: string, lineId: string, qty: number) =>
    call(w.app, "POST", `/api/purchase-orders/${poId}/receive`, w.owner, { vatFils: 0, lines: [{ poLineId: lineId, qty, unitCostFils: 1000 }] });
  /** A job card with a typed part line, requested and ordered from Gulf Parts. */
  const orderedJob = async () => {
    const job = await w.jobCard([TYPED]);
    const poId = (await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    const order = await orderRequest(w.app, w.owner, poId, gulf.id, 1000);
    return { job, order };
  };
  return { ...w, gulf, typedPo, link, receive, orderedJob };
}

describe("a typed PO line joins the catalogue", () => {
  it("links a typed line on a sent PO and receiving adds stock", async () => {
    const s = await setup();
    const po = await s.typedPo([{ description: "Brake pad front", qty: 2 }]);
    expect(po.lines[0]).toMatchObject({ partId: null, linkable: true });
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const res = await s.link(po.id, po.lines[0].id, part.id);
    expect(res.status).toBe(200);
    expect(res.body.purchaseOrder.lines[0]).toMatchObject({ partId: part.id, partNo: "BP-221", stocked: true, linkable: false });
    expect(res.body.purchaseOrder.version).toBeGreaterThan(po.version);
    expect((await s.receive(po.id, po.lines[0].id, 2)).status).toBe(200);
    expect(await onHand(s.app, s.owner, part.id)).toBe(2);
  });

  it("job stock nets to zero: the job card's line is linked too", async () => {
    const s = await setup();
    const { job, order } = await s.orderedJob();
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(200);
    const doc = (await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document;
    expect(doc.lines[0].partId).toBe(part.id);
    await approveJob(s.app, s.owner, job.id);
    expect(await onHand(s.app, s.owner, part.id)).toBe(-2);
    expect((await s.receive(order.id, order.lines[0].id, 2)).status).toBe(200);
    expect(await onHand(s.app, s.owner, part.id)).toBe(0);
  });

  it("an approved job takes the part as soon as it is linked", async () => {
    const s = await setup();
    const { job, order } = await s.orderedJob();
    await approveJob(s.app, s.owner, job.id);
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(200);
    expect(await onHand(s.app, s.owner, part.id)).toBe(-2);
  });

  it("refuses lines that can't be linked", async () => {
    const s = await setup();
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const received = await s.typedPo([{ description: "Belt", qty: 2 }]);
    await s.receive(received.id, received.lines[0].id, 1);
    const r1 = await s.link(received.id, received.lines[0].id, part.id);
    expect(r1.status).toBe(409);
    expect(r1.body.error ?? r1.body.message).toMatch(/received/);

    const used = await s.typedPo([{ description: "Alternator", qty: 1 }]);
    s.app.db.run("UPDATE po_lines SET condition = 'used' WHERE id = ?", [used.lines[0].id]);
    expect((await s.link(used.id, used.lines[0].id, part.id)).status).toBe(400);

    const { job, order } = await s.orderedJob();
    s.app.db.run("UPDATE documents SET status = 'converted' WHERE id = ?", [job.id]);
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(409);

    const fresh = await s.typedPo([{ description: "Wiper", qty: 1 }]);
    expect((await s.link(fresh.id, fresh.lines[0].id, part.id, s.advisor)).status).toBe(403);
    expect((await s.link(fresh.id, fresh.lines[0].id, "00000000-0000-4000-8000-000000000099")).status).toBe(400);
    expect((await s.link(fresh.id, fresh.lines[0].id, part.id)).status).toBe(200);
    expect((await s.link(fresh.id, fresh.lines[0].id, part.id)).status).toBe(409);
    expect((await s.link(fresh.id, "00000000-0000-4000-8000-000000000098", part.id)).status).toBe(404);
  });

  it("linking twice: two lines on one order, one after the other", async () => {
    const s = await setup();
    const po = await s.typedPo([{ description: "Brake pad front", qty: 2 }, { description: "Brake pad rear", qty: 2 }]);
    const front = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const rear = await createPart(s.app, s.owner, { partNo: "BP-222", name: "Brake pad rear" });
    expect((await s.link(po.id, po.lines[0].id, front.id)).status).toBe(200);
    expect((await s.link(po.id, po.lines[1].id, rear.id)).status).toBe(200);
  });

  it("draft save links the job line", async () => {
    const s = await setup();
    const job = await s.jobCard([TYPED]);
    const poId = (await call(s.app, "POST", "/api/purchase-requests", s.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    const draft = (await call(s.app, "GET", `/api/purchase-orders/${poId}`, s.owner)).body.purchaseOrder;
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const l = draft.lines[0];
    const saved = await call(s.app, "PATCH", `/api/purchase-orders/${poId}`, s.owner, {
      version: draft.version, lines: [{ id: l.id, partId: part.id, description: l.description, qty: l.qty, unitCostFils: 0, jobDocumentId: job.id }],
    });
    expect(saved.status).toBe(200);
    expect((await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document.lines[0].partId).toBe(part.id);
  });

  it("a job card converted to a draft invoice: the order line can still be linked, and the invoice line gets the part", async () => {
    const s = await setup();
    const { job, order } = await s.orderedJob();
    await approveJob(s.app, s.owner, job.id);
    for (const step of ["start", "ready_for_qc", "qc_passed"]) {
      expect((await call(s.app, "POST", `/api/documents/${job.id}/step`, s.owner, { step })).status, step).toBe(200);
    }
    const inv = (await call(s.app, "POST", `/api/documents/${job.id}/convert`, s.owner, {})).body.document;
    expect(inv.status).toBe("draft");
    const po = (await call(s.app, "GET", `/api/purchase-orders/${order.id}`, s.owner)).body.purchaseOrder;
    expect(po.lines[0].linkable).toBe(true);
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(200);
    expect((await call(s.app, "GET", `/api/documents/${inv.id}`, s.owner)).body.document.lines[0].partId).toBe(part.id);
    expect(await onHand(s.app, s.owner, part.id)).toBe(-2);
    await s.receive(order.id, order.lines[0].id, 2);
    expect(await onHand(s.app, s.owner, part.id)).toBe(0);
  });

  it("a draft save for a job that can't change still keeps the part on the order line (as before)", async () => {
    const s = await setup();
    const job = await s.jobCard([TYPED]);
    const poId = (await call(s.app, "POST", "/api/purchase-requests", s.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    s.app.db.run("UPDATE documents SET status = 'converted' WHERE id = ?", [job.id]);
    const draft = (await call(s.app, "GET", `/api/purchase-orders/${poId}`, s.owner)).body.purchaseOrder;
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const l = draft.lines[0];
    const saved = await call(s.app, "PATCH", `/api/purchase-orders/${poId}`, s.owner, {
      version: draft.version, notes: "Call before delivery", lines: [{ id: l.id, partId: part.id, description: l.description, qty: l.qty, unitCostFils: 0, jobDocumentId: job.id }],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.purchaseOrder).toMatchObject({ notes: "Call before delivery" });
    expect(saved.body.purchaseOrder.lines[0].partId).toBe(part.id);
    expect((await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document.lines[0].partId).toBeNull();
  });
  it("a PO line tells how many of its part are on the shelf, after receiving too", async () => {
    const s = await setup();
    const part = await createPart(s.app, s.owner, { partNo: "AF-300", name: "Air filter" }, { qty: 5, unitCostFils: 3000 });
    const po = await s.typedPo([{ description: "Air filter", qty: 2 }, { description: "Sublet: radiator repair", qty: 1 }]);
    expect(po.lines[1].partOnHand).toBeNull();
    const linked = (await s.link(po.id, po.lines[0].id, part.id)).body.purchaseOrder;
    expect(linked.lines[0].partOnHand).toBe(5);
    await s.receive(po.id, po.lines[0].id, 2);
    const after = (await call(s.app, "GET", `/api/purchase-orders/${po.id}`, s.owner)).body.purchaseOrder;
    expect(after.lines[0].partOnHand).toBe(7);
    expect(after.lines[1].partOnHand).toBeNull();
  });
  it("refuses a part that is no longer in use, or a kit", async () => {
    const s = await setup();
    const po = await s.typedPo([{ description: "Brake pad front", qty: 2 }]);
    const old = await createPart(s.app, s.owner, { partNo: "OLD-1", name: "Old pad" });
    s.app.db.run("UPDATE parts SET active = 0 WHERE id = ?", [old.id]);
    const inactive = await s.link(po.id, po.lines[0].id, old.id);
    expect(inactive.status).toBe(400);
    expect(inactive.body.error).toMatch(/no longer in use/);
    const kit = await createPart(s.app, s.owner, { partNo: "KIT-1", name: "Brake kit" });
    s.app.db.run("UPDATE parts SET is_kit = 1, stocked = 0 WHERE id = ?", [kit.id]);
    const asKit = await s.link(po.id, po.lines[0].id, kit.id);
    expect(asKit.status).toBe(400);
    expect(asKit.body.error).toMatch(/kit/);
    expect((await call(s.app, "GET", `/api/purchase-orders/${po.id}`, s.owner)).body.purchaseOrder.lines[0].partId).toBeNull();
  });

  it("a job line that isn't a part keeps no part when its order line is linked", async () => {
    const s = await setup();
    const { job, order } = await s.orderedJob();
    s.app.db.run("UPDATE document_lines SET kind = 'other' WHERE document_id = ?", [job.id]);
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(200);
    expect((await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document.lines[0].partId).toBeNull();
  });

  it("a tyre linked before delivery comes in with its DOT codes", async () => {
    const s = await setup();
    const po = await s.typedPo([{ description: "Michelin LTX 265/65R17", qty: 2 }]);
    const tyre = await createPart(s.app, s.owner, { partNo: "MICH-1", name: "Michelin LTX", tracking: "dot" });
    const linked = (await s.link(po.id, po.lines[0].id, tyre.id)).body.purchaseOrder;
    expect(linked.lines[0].partTracking).toBe("dot");
    const noCodes = await s.receive(po.id, po.lines[0].id, 2);
    expect(noCodes.status).toBe(400);
    const res = await call(s.app, "POST", `/api/purchase-orders/${po.id}/receive`, s.owner, {
      vatFils: 0, lines: [{ poLineId: po.lines[0].id, qty: 2, unitCostFils: 1000, units: ["0125", "0225"] }],
    });
    expect(res.status).toBe(200);
    expect(await onHand(s.app, s.owner, tyre.id)).toBe(2);
    expect(s.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_units WHERE part_id = ?", [tyre.id])!.n).toBe(2);
  });

  it("with stock set to block, a linked job is still approved before its delivery (approval never blocks), and nets to zero", async () => {
    const s = await setup();
    await call(s.app, "PUT", "/api/settings/inventory", s.owner, { belowZero: "block" });
    const { job, order } = await s.orderedJob();
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    expect((await s.link(order.id, order.lines[0].id, part.id)).status).toBe(200);
    await approveJob(s.app, s.owner, job.id);
    expect(await onHand(s.app, s.owner, part.id)).toBe(-2);
    expect((await s.receive(order.id, order.lines[0].id, 2)).status).toBe(200);
    expect(await onHand(s.app, s.owner, part.id)).toBe(0);
  });

  it("with stock set to block, a draft save that links an approved job's line still saves", async () => {
    const s = await setup();
    await call(s.app, "PUT", "/api/settings/inventory", s.owner, { belowZero: "block" });
    const job = await s.jobCard([TYPED]);
    const poId = (await call(s.app, "POST", "/api/purchase-requests", s.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    await approveJob(s.app, s.owner, job.id);
    const draft = (await call(s.app, "GET", `/api/purchase-orders/${poId}`, s.owner)).body.purchaseOrder;
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const l = draft.lines[0];
    const saved = await call(s.app, "PATCH", `/api/purchase-orders/${poId}`, s.owner, {
      version: draft.version, lines: [{ id: l.id, partId: part.id, description: l.description, qty: l.qty, unitCostFils: 0, jobDocumentId: job.id }],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.purchaseOrder.lines[0].partId).toBe(part.id);
  });

  it("a draft save that gives a line its part and another open job still links the job card line waiting on it", async () => {
    const s = await setup();
    const job = await s.jobCard([TYPED]);
    const other = await s.jobCard([{ kind: "labour", description: "Check brakes", qty: 1, unitPriceFils: 10000, discountPct: 0 }]);
    const poId = (await call(s.app, "POST", "/api/purchase-requests", s.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    const draft = (await call(s.app, "GET", `/api/purchase-orders/${poId}`, s.owner)).body.purchaseOrder;
    const part = await createPart(s.app, s.owner, { partNo: "BP-221", name: "Brake pad front" });
    const l = draft.lines[0];
    const saved = await call(s.app, "PATCH", `/api/purchase-orders/${poId}`, s.owner, {
      version: draft.version, lines: [{ id: l.id, partId: part.id, description: l.description, qty: l.qty, unitCostFils: 0, jobDocumentId: other.id }],
    });
    expect(saved.status).toBe(200);
    expect((await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document.lines[0].partId).toBe(part.id);
  });
  it("a draft save with a kit keeps it on the order line only (as before): the job card line isn't given a kit", async () => {
    const s = await setup();
    const job = await s.jobCard([TYPED]);
    const poId = (await call(s.app, "POST", "/api/purchase-requests", s.owner, { documentId: job.id, position: 0, qty: 2 })).body.document.lines[0].purchaseOrderId;
    const draft = (await call(s.app, "GET", `/api/purchase-orders/${poId}`, s.owner)).body.purchaseOrder;
    const kit = await createPart(s.app, s.owner, { partNo: "KIT-1", name: "Brake kit" });
    s.app.db.run("UPDATE parts SET is_kit = 1, stocked = 0 WHERE id = ?", [kit.id]);
    const l = draft.lines[0];
    const saved = await call(s.app, "PATCH", `/api/purchase-orders/${poId}`, s.owner, {
      version: draft.version, lines: [{ id: l.id, partId: kit.id, description: l.description, qty: l.qty, unitCostFils: 0, jobDocumentId: job.id }],
    });
    expect(saved.status).toBe(200);
    expect((await call(s.app, "GET", `/api/documents/${job.id}`, s.owner)).body.document.lines[0].partId).toBeNull();
  });
});
