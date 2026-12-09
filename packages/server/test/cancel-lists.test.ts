import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { queueReminders } from "../src/messages/outbox";
import { call, createPart, makeApp, setUp } from "./helpers";

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };

async function world() {
  const app = await makeApp();
  const owner = await setUp(app);
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true, creditLimitFils: 10_000_000, termsDays: 3 })).body.customer;
  await call(app, "POST", `/api/customers/${customer.id}/contacts`, owner, { name: "Accounts", email: "accounts@gulffleet.ae", getsInvoices: true, getsStatements: true });
  const other = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Desert Cabs" })).body.customer;
  const doc = async (type: string, lines: unknown[], customerId = customer.id) => {
    const r = await call(app, "POST", "/api/documents", owner, { type, customerId, lines });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.document;
  };
  const cancel = async (id: string) => {
    const r = await call(app, "POST", `/api/documents/${id}/cancel`, owner, { remark: "Customer declined" });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  };
  const list = async (query: string) => (await call(app, "GET", `/api/documents?${query}`, owner)).body.documents as { id: string; cancelled: { remark: string } | null }[];
  return { app, owner, customer, other, doc, cancel, list };
}

describe("cancelled records leave open work", () => {
  it("list hides cancelled by default and shows them with cancelled=show", async () => {
    const w = await world();
    const live = await w.doc("estimate", [LABOUR]);
    const gone = await w.doc("estimate", [LABOUR]);
    await w.cancel(gone.id);
    expect((await w.list("type=estimate")).map((d) => d.id)).toEqual([live.id]);
    expect((await w.list("type=estimate&cancelled=hide")).map((d) => d.id)).toEqual([live.id]);
    const shown = await w.list("type=estimate&cancelled=show");
    expect(shown.map((d) => d.id).sort()).toEqual([live.id, gone.id].sort());
    expect(shown.find((d) => d.id === gone.id)!.cancelled).toMatchObject({ remark: "Customer declined" });
    expect(shown.find((d) => d.id === live.id)!.cancelled).toBeNull();
    expect((await call(w.app, "GET", "/api/documents?cancelled=bogus", w.owner)).status).toBe(400);
  });

  it("customer and vehicle filters still hide unless asked", async () => {
    const w = await world();
    const vehicle = (await call(w.app, "POST", "/api/vehicles", w.owner, { customerId: w.customer.id, plate: "A 1234", make: "Toyota", model: "Hilux" })).body.vehicle;
    const mk = async (customerId: string, vehicleId?: string) => {
      const r = await call(w.app, "POST", "/api/documents", w.owner, { type: "estimate", customerId, vehicleId, lines: [LABOUR] });
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
      return r.body.document;
    };
    const live = await mk(w.customer.id, vehicle.id);
    const gone = await mk(w.customer.id, vehicle.id);
    await mk(w.other.id);
    await w.cancel(gone.id);
    expect((await w.list(`customerId=${w.customer.id}`)).map((d) => d.id)).toEqual([live.id]);
    expect((await w.list(`vehicleId=${vehicle.id}`)).map((d) => d.id)).toEqual([live.id]);
    expect((await w.list(`customerId=${w.customer.id}&cancelled=show`)).map((d) => d.id).sort()).toEqual([live.id, gone.id].sort());
    expect((await w.list(`vehicleId=${vehicle.id}&cancelled=show`)).map((d) => d.id).sort()).toEqual([live.id, gone.id].sort());
  });

  it("cancelled job card reserves no stock", async () => {
    const w = await world();
    const part = await createPart(w.app, w.owner, { partNo: "OF-1", name: "Oil filter", stocked: false });
    const job = await w.doc("jobcard", [{ kind: "part", partId: part.id, description: "Oil filter", qty: 1, unitPriceFils: 5000, discountPct: 0 }]);
    const toggle = () => call(w.app, "PATCH", `/api/parts/${part.id}`, w.owner, { partNo: "OF-1", name: "Oil filter", unit: "each", stocked: true, sellPriceFils: 3500, reorderLevel: 0, active: true });
    const blocked = await toggle();
    expect(blocked.status).toBe(409);
    expect(blocked.body.error ?? blocked.body.message).toContain(job.number);
    await w.cancel(job.id);
    expect((await toggle()).status).toBe(200);
  });

  it("no parts request on a cancelled job card", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [{ kind: "part", description: "Wiper", qty: 1, unitPriceFils: 3000, discountPct: 0 }]);
    await w.cancel(job.id);
    const res = await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position: 0, qty: 1 });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain(`${job.number} was cancelled`);
  });

  it("a cancelled job card's used parts are not waiting to be bought", async () => {
    const w = await world();
    const used = { kind: "part", description: "Used alternator", qty: 1, unitPriceFils: 9000, discountPct: 0, condition: "used" };
    const live = await w.doc("jobcard", [used]);
    const gone = await w.doc("jobcard", [used]);
    const ids = async () => (await call(w.app, "GET", "/api/used-parts-to-buy", w.owner)).body.items.map((i: { documentId: string }) => i.documentId).sort();
    expect(await ids()).toEqual([live.id, gone.id].sort());
    await w.cancel(gone.id);
    expect(await ids()).toEqual([live.id]);
  });

  it("no reminder for a cancelled invoice", async () => {
    const w = await world();
    const m = (await call(w.app, "GET", "/api/settings", w.owner)).body.settings.messages;
    await call(w.app, "PUT", "/api/settings/messages", w.owner, {
      ...m, smtpHost: "mail.example.com", fromAddress: "garage@example.com", fromName: "Al Quoz Auto Care", payment_due: { ...m.payment_due, on: true },
    });
    const issue = async () => {
      const inv = await w.doc("invoice", [LABOUR]);
      return (await call(w.app, "POST", `/api/documents/${inv.id}/issue`, w.owner)).body.document;
    };
    const live = await issue();
    const gone = await issue();
    await w.cancel(gone.id);
    // Even were it still owing, the cancelled invoice is not chased (its credit note nets it and marks it paid in practice).
    w.app.db.run("UPDATE documents SET credited_fils = 0, status = 'issued' WHERE id = ?", [gone.id]);
    expect(queueReminders(w.app.db, dubaiDate(new Date().toISOString()))).toBe(1);
    expect(w.app.db.all<{ dedupe_key: string }>("SELECT dedupe_key FROM messages").map((r) => r.dedupe_key.split(":")[1])).toEqual([live.id]);
  });

  it("a request's job shows its live estimate, never a cancelled one", async () => {
    const w = await world();
    const job = await w.doc("jobcard", [{ kind: "part", description: "Wiper", qty: 1, unitPriceFils: 3000, discountPct: 0 }]);
    const poId = (await call(w.app, "POST", "/api/purchase-requests", w.owner, { documentId: job.id, position: 0, qty: 1 })).body.document.lines[0].purchaseOrderId;
    const estimateOf = async () => (await call(w.app, "GET", `/api/purchase-orders/${poId}`, w.owner)).body.purchaseOrder.job.estimate;
    const made = async () => {
      const r = await call(w.app, "POST", `/api/documents/${job.id}/estimate`, w.owner, {});
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
      return r.body.document;
    };
    const first = await made();
    expect(await estimateOf()).toMatchObject({ number: first.number });
    await w.cancel(first.id);
    expect(await estimateOf()).toBeNull();
    const second = await made();
    expect(second.id).not.toBe(first.id);
    expect(await estimateOf()).toMatchObject({ number: second.number });
  });
});
