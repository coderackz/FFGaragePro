import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { SCHEMA_VERSION } from "../src/migrations";
import { addUser, call, createPart, makeApp, setUp, tempDir } from "./helpers";

async function garage() {
  const app = await makeApp();
  const owner = await setUp(app);
  const supplier = async (name: string) => (await call(app, "POST", "/api/suppliers", owner, { name })).body.supplier as { id: string; name: string };
  const gulf = await supplier("Gulf Parts");
  const deira = await supplier("Deira Parts");
  const patch = (id: string, body: unknown, token = owner) => call(app, "PATCH", `/api/purchase-orders/${id}`, token, body);
  const get = async (id: string) => (await call(app, "GET", `/api/purchase-orders/${id}`, owner)).body.purchaseOrder;
  const line = (description: string, qty: number, unitCostFils: number) => ({ partId: null, description, qty, unitCostFils });
  const sent = async (lines = [line("Brake pads", 2, 4500), line("Wiper blades", 1, 2000)]) => {
    const po = (await call(app, "POST", "/api/purchase-orders", owner, { supplierId: gulf.id, lines })).body.purchaseOrder;
    return (await patch(po.id, { status: "sent" })).body.purchaseOrder;
  };
  const receive = (po: any, i: number, qty: number) =>
    call(app, "POST", `/api/purchase-orders/${po.id}/receive`, owner, { vatFils: 0, lines: [{ poLineId: po.lines[i].id, qty, unitCostFils: po.lines[i].unitCostFils }] });
  const message = (id: string, supplierId: string) =>
    call(app, "POST", `/api/purchase-orders/${id}/messages`, owner, { supplierId, channel: "whatsapp", recipient: "971501234567", body: "Our order" });
  return { app, owner, gulf, deira, patch, get, line, sent, receive, message };
}
const asInput = (po: any) => po.lines.map((l: any) => ({ id: l.id, partId: l.partId, description: l.description, qty: l.qty, unitCostFils: l.unitCostFils, jobDocumentId: l.jobDocumentId }));

describe("a purchase order edited after it was sent", () => {
  it("takes new quantities, prices and lines, keeps the ids of those that stay, and says it changed", async () => {
    const g = await garage();
    const po = await g.sent();
    expect(po).toMatchObject({ status: "sent", editable: true, changedSinceSent: false });
    const [pads] = asInput(po);
    const res = await g.patch(po.id, { version: po.version, lines: [{ ...pads, qty: 4, unitCostFils: 4000 }, g.line("Oil filter", 3, 1000)] });
    expect(res.status).toBe(200);
    expect(res.body.purchaseOrder).toMatchObject({ status: "sent", changedSinceSent: true, netFils: 19000 });
    expect(res.body.purchaseOrder.lines.map((l: any) => [l.description, l.qty])).toEqual([["Brake pads", 4], ["Oil filter", 3]]);
    expect(res.body.purchaseOrder.lines[0].id).toBe(po.lines[0].id);
    const list = (await call(g.app, "GET", "/api/purchase-orders", g.owner)).body.purchaseOrders;
    expect(list[0]).toMatchObject({ number: po.number, changedSinceSent: true });
  });

  it("can go to another supplier; a draft too", async () => {
    const g = await garage();
    const po = await g.sent();
    const moved = (await g.patch(po.id, { supplierId: g.deira.id })).body.purchaseOrder;
    expect(moved).toMatchObject({ supplier: { id: g.deira.id }, changedSinceSent: true, status: "sent" });
    const draft = (await call(g.app, "POST", "/api/purchase-orders", g.owner, { supplierId: g.gulf.id, lines: [] })).body.purchaseOrder;
    expect((await g.patch(draft.id, { supplierId: g.deira.id })).body.purchaseOrder).toMatchObject({ supplier: { id: g.deira.id }, changedSinceSent: false, status: "draft" });
    expect((await g.patch(draft.id, { supplierId: "00000000-0000-4000-8000-00000000dead" })).status).toBe(404);
  });

  it("isn't changed by saving it as it was, or by its dates", async () => {
    const g = await garage();
    const po = await g.sent();
    const same = (await g.patch(po.id, { lines: asInput(po), notes: po.notes, supplierId: g.gulf.id, expectedDate: "2030-01-01" })).body.purchaseOrder;
    expect(same).toMatchObject({ changedSinceSent: false, expectedDate: "2030-01-01" });
    expect((await g.patch(po.id, { notes: "Deliver to the back gate" })).body.purchaseOrder.changedSinceSent).toBe(true);
  });

  it("is up to date again once sent to the vendor, or marked as sent", async () => {
    const g = await garage();
    const po = await g.sent();
    await g.patch(po.id, { notes: "Urgent" });
    const again = await g.message(po.id, g.gulf.id);
    expect(again.status).toBe(200);
    expect(again.body.purchaseOrder).toMatchObject({ status: "sent", changedSinceSent: false });
    await g.patch(po.id, { notes: "Not urgent" });
    expect((await g.patch(po.id, { status: "sent" })).body.purchaseOrder.changedSinceSent).toBe(false);
    // Nothing new to tell them: as before.
    expect((await g.patch(po.id, { status: "sent" })).status).toBe(409);
  });

  it("is locked from its first delivery, and when cancelled", async () => {
    const g = await garage();
    const po = await g.sent();
    expect((await g.receive(po, 0, 1)).status).toBe(200);
    const part = await g.get(po.id);
    expect(part).toMatchObject({ status: "part_received", editable: false, changedSinceSent: false });
    for (const body of [{ lines: asInput(po) }, { supplierId: g.deira.id }]) {
      const res = await g.patch(po.id, body);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe(`Part of ${po.number} has been received, so it can't be changed`);
    }
    const off = await g.sent();
    await g.patch(off.id, { status: "cancelled" });
    const res = await g.patch(off.id, { lines: [] });
    expect([res.status, res.body.error]).toEqual([409, `${off.number} is cancelled`]);
    expect((await g.get(off.id)).editable).toBe(false);
  });

  it("a request has no vendor to change: it's ordered from one", async () => {
    const g = await garage();
    const c = (await call(g.app, "POST", "/api/customers", g.owner, { name: "Ahmed" })).body.customer;
    const job = (await call(g.app, "POST", "/api/documents", g.owner, { type: "jobcard", customerId: c.id, lines: [{ kind: "part", description: "Horn", qty: 1, unitPriceFils: 5000, discountPct: 0 }] })).body.document;
    const requested = (await call(g.app, "POST", "/api/purchase-requests", g.owner, { documentId: job.id, position: 0, qty: 1 })).body.document.lines[0];
    expect((await g.patch(requested.purchaseOrderId, { supplierId: g.gulf.id })).status).toBe(409);
  });

  it("a part taken off can be requested on its job card again", async () => {
    const g = await garage();
    const c = (await call(g.app, "POST", "/api/customers", g.owner, { name: "Ahmed" })).body.customer;
    const job = (await call(g.app, "POST", "/api/documents", g.owner, { type: "jobcard", customerId: c.id, lines: [{ kind: "part", description: "Horn", qty: 1, unitPriceFils: 5000, discountPct: 0 }] })).body.document;
    const { purchaseOrderId: id, poLineId } = (await call(g.app, "POST", "/api/purchase-requests", g.owner, { documentId: job.id, position: 0, qty: 1 })).body.document.lines[0];
    await call(g.app, "POST", `/api/purchase-orders/${id}/quotes`, g.owner, { vendors: [{ supplierId: g.gulf.id }] });
    const priced = (await call(g.app, "PUT", `/api/purchase-orders/${id}/quote-prices`, g.owner, { prices: [{ supplierId: g.gulf.id, poLineId, unitCostFils: 1000 }] })).body.purchaseOrder;
    expect((await call(g.app, "POST", `/api/purchase-orders/${id}/order`, g.owner, { version: priced.version, choices: [{ poLineId, supplierId: g.gulf.id }] })).status).toBe(200);
    await g.patch(id, { status: "sent" });
    expect((await g.patch(id, { lines: [g.line("Horn, loud", 1, 1500)] })).status).toBe(200);
    const after = (await call(g.app, "GET", `/api/documents/${job.id}`, g.owner)).body.document.lines[0];
    expect(after.poLineId ?? null).toBeNull();
  });

  it("someone who can't see costs doesn't wipe them by saving", async () => {
    const g = await garage();
    const role = (await call(g.app, "POST", "/api/roles", g.owner, { name: "Storekeeper", permissions: { areas: { purchases: "edit" }, rights: [] }, maxDiscountPct: 0 })).body.role;
    const keeper = await addUser(g.app, g.owner, role.id, "keeper");
    const po = await g.sent();
    const seen = (await call(g.app, "GET", `/api/purchase-orders/${po.id}`, keeper)).body.purchaseOrder;
    expect(seen.lines[0].unitCostFils).toBeUndefined();
    const lines = asInput(seen).map((l: any) => ({ ...l, unitCostFils: 0 }));
    lines[0].qty = 3;
    expect((await g.patch(po.id, { lines }, keeper)).status).toBe(200);
    expect(await g.get(po.id)).toMatchObject({ netFils: 15500, lines: [{ qty: 3, unitCostFils: 4500 }, { unitCostFils: 2000 }] });
  });

  it("a stale screen can't save over it", async () => {
    const g = await garage();
    const po = await g.sent();
    await g.patch(po.id, { version: po.version, notes: "First" });
    expect((await g.patch(po.id, { version: po.version, lines: [] })).status).toBe(409);
  });

  it("the activity log records what changed after it was sent, not edits to a draft", async () => {
    const g = await garage();
    const log = () => g.app.db.all<{ entity_id: string; before: string; after: string }>("SELECT entity_id, before, after FROM audit_log WHERE action = 'purchase_order.change'");
    const draft = (await call(g.app, "POST", "/api/purchase-orders", g.owner, { supplierId: g.gulf.id, lines: [] })).body.purchaseOrder;
    await g.patch(draft.id, { notes: "x" });
    expect(log()).toEqual([]);
    const po = await g.sent();
    await g.patch(po.id, { supplierId: g.deira.id, lines: [{ ...asInput(po)[0], qty: 5 }] });
    expect(log()).toHaveLength(1);
    expect(JSON.parse(log()[0]!.before)).toMatchObject({ number: po.number, supplier: "Gulf Parts", netFils: 11000 });
    expect(JSON.parse(log()[0]!.after)).toMatchObject({ number: po.number, supplier: "Deira Parts", netFils: 22500 });
  });

  it("a catalogue part on it is received into stock at the new quantity", async () => {
    const g = await garage();
    const part = await createPart(g.app, g.owner);
    const po = await g.sent([{ partId: part.id, description: "Oil filter", qty: 1, unitCostFils: 1000 } as any]);
    const changed = (await g.patch(po.id, { lines: [{ ...asInput(po)[0], qty: 3 }] })).body.purchaseOrder;
    const done = await g.receive(changed, 0, 3);
    expect(done.body.purchaseOrder).toMatchObject({ status: "received", changedSinceSent: false });
    expect((await call(g.app, "GET", `/api/parts/${part.id}`, g.owner)).body.part.onHand).toBe(3);
  });
});

describe("migration 40", () => {
  it("adds when an order was changed after sending; none are marked changed", () => {
    const file = join(tempDir(), "garage.db");
    const T = "2026-12-28T08:00:00.000Z";
    const old = new Db(file, { migrateTo: 39 });
    old.run("INSERT INTO suppliers (id, name, created_at, updated_at) VALUES ('s1', 'Parts Co', ?, ?)", [T, T]);
    old.run("INSERT INTO purchase_orders (id, seq, number, supplier_id, status, created_at, updated_at) VALUES ('p1', 1, 'PO-00001', 's1', 'sent', ?, ?)", [T, T]);
    old.close();
    const db = new Db(file);
    expect(db.get("SELECT changed_at, updated_at FROM purchase_orders")).toEqual({ changed_at: null, updated_at: T });
    expect(SCHEMA_VERSION).toBe(40);
    db.close();
  });
});
