import { describe, expect, it } from "vitest";
import { addUser, call, makeApp, setUp } from "./helpers";

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };

async function world() {
  const app = await makeApp();
  const owner = await setUp(app);
  const mk = async (name: string, extra: object = {}) => (await call(app, "POST", "/api/customers", owner, { name, ...extra })).body.customer;
  const veh = async (customerId: string, plate: string) => (await call(app, "POST", "/api/vehicles", owner, { customerId, plate })).body.vehicle;
  const doc = async (type: string, customerId: string, vehicleId?: string) => {
    const r = await call(app, "POST", "/api/documents", owner, { type, customerId, vehicleId, lines: [LABOUR] });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.document;
  };
  const audits = (action: string) => app.db.all<{ after: string }>("SELECT after FROM audit_log WHERE action = ?", [action]);
  return { app, owner, mk, veh, doc, audits };
}

describe("archive, restore, delete and transfer", () => {
  it("delete a customer without history", async () => {
    const w = await world();
    const c = await w.mk("Fresh Co");
    const v = await w.veh(c.id, "DXB A 1");
    await call(w.app, "POST", `/api/customers/${c.id}/contacts`, w.owner, { name: "Ali" });
    await call(w.app, "PUT", `/api/vehicles/${v.id}/files/front`, w.owner, { fileName: "a.jpg", base64: "AAAA" });
    expect((await call(w.app, "DELETE", `/api/customers/${c.id}`, w.owner)).status).toBe(200);
    expect((await call(w.app, "GET", `/api/customers/${c.id}`, w.owner)).status).toBe(404);
    for (const t of ["vehicles", "vehicle_files", "customer_contacts"]) expect(w.app.db.all(`SELECT 1 FROM ${t}`)).toHaveLength(0);
    expect(w.audits("customer.delete")).toHaveLength(1);
    const v2 = await w.veh((await w.mk("Other")).id, "DXB A 2");
    expect((await call(w.app, "DELETE", `/api/vehicles/${v2.id}`, w.owner)).status).toBe(200);
  });

  it("delete refused with history", async () => {
    const w = await world();
    const c = await w.mk("Busy Co");
    const v = await w.veh(c.id, "DXB B 1");
    await w.doc("estimate", c.id, v.id);
    const r = await call(w.app, "DELETE", `/api/customers/${c.id}`, w.owner);
    expect(r.status).toBe(409);
    expect(r.body.error ?? r.body.message).toBe("Busy Co has history — archive it instead");
    expect((await call(w.app, "DELETE", `/api/vehicles/${v.id}`, w.owner)).status).toBe(409);
    const o = await w.mk("Owes Co", { openingBalanceFils: 5000, openingBalanceDate: "2026-01-01" });
    expect((await call(w.app, "DELETE", `/api/customers/${o.id}`, w.owner)).status).toBe(409);
  });

  it("archive refused with an open job card", async () => {
    const w = await world();
    const c = await w.mk("Open Co");
    const v = await w.veh(c.id, "DXB C 1");
    const job = await w.doc("jobcard", c.id, v.id);
    const r = await call(w.app, "POST", `/api/customers/${c.id}/archive`, w.owner);
    expect(r.status).toBe(409);
    expect(r.body.error ?? r.body.message).toBe(`Finish or cancel ${job.number} first`);
    expect((await call(w.app, "POST", `/api/vehicles/${v.id}/archive`, w.owner)).status).toBe(409);
    const detail = await call(w.app, "GET", `/api/customers/${c.id}`, w.owner);
    expect(detail.body.customer.openWork).toEqual([job.number]);
    expect(detail.body.vehicles[0]).toMatchObject({ hasHistory: true, openWork: [job.number] });
    await call(w.app, "POST", `/api/documents/${job.id}/cancel`, w.owner, { remark: "No longer needed" });
    expect((await call(w.app, "POST", `/api/customers/${c.id}/archive`, w.owner)).status).toBe(200);
  });

  it("archiving a customer archives their vehicles; restore brings back only the customer", async () => {
    const w = await world();
    const c = await w.mk("Cabs", { openingBalanceFils: 7000, openingBalanceDate: "2026-01-01" });
    const v = await w.veh(c.id, "DXB D 1");
    const a = await call(w.app, "POST", `/api/customers/${c.id}/archive`, w.owner);
    expect(a.body.balanceFils).toBe(7000);
    expect(a.body.customer.archivedAt).toBeTruthy();
    const d = await call(w.app, "GET", `/api/customers/${c.id}`, w.owner);
    expect(d.body.vehicles[0].archivedAt).toBe(a.body.customer.archivedAt);
    expect((await call(w.app, "POST", `/api/customers/${c.id}/restore`, w.owner)).body.customer.archivedAt).toBeNull();
    const after = await call(w.app, "GET", `/api/customers/${c.id}`, w.owner);
    expect(after.body.vehicles[0].archivedAt).toBeTruthy();
    expect((await call(w.app, "POST", `/api/vehicles/${v.id}/restore`, w.owner)).body.vehicle.archivedAt).toBeNull();
    expect(["customer.archive", "customer.restore"].map((x) => w.audits(x).length)).toEqual([1, 1]);
    expect(w.audits("vehicle.restore")).toHaveLength(1);
  });

  it("restoring a vehicle of an archived customer is refused", async () => {
    const w = await world();
    const c = await w.mk("Cabs");
    const v = await w.veh(c.id, "DXB E 1");
    await call(w.app, "POST", `/api/customers/${c.id}/archive`, w.owner);
    const r = await call(w.app, "POST", `/api/vehicles/${v.id}/restore`, w.owner);
    expect(r.status).toBe(409);
    expect(r.body.error ?? r.body.message).toBe("Restore Cabs first");
  });

  it("archived hidden from lists and shown with archived=show", async () => {
    const w = await world();
    const live = await w.mk("Live Co");
    const gone = await w.mk("Gone Co");
    const lv = await w.veh(live.id, "DXB F 1");
    await w.veh(gone.id, "DXB F 2");
    await call(w.app, "POST", `/api/customers/${gone.id}/archive`, w.owner);
    const ids = async (url: string, key: string) => (await call(w.app, "GET", url, w.owner)).body[key].map((x: any) => x.id).sort();
    expect(await ids("/api/customers", "customers")).toEqual([live.id]);
    expect(await ids("/api/customers?archived=show", "customers")).toEqual([live.id, gone.id].sort());
    expect(await ids("/api/customers?archived=only", "customers")).toEqual([gone.id]);
    expect(await ids("/api/vehicles", "vehicles")).toEqual([lv.id]);
    expect((await call(w.app, "GET", "/api/vehicles?archived=show", w.owner)).body.vehicles).toHaveLength(2);
    expect((await call(w.app, "GET", "/api/vehicles?archived=only", w.owner)).body.vehicles).toHaveLength(1);
    expect((await call(w.app, "GET", "/api/customers?archived=bogus", w.owner)).status).toBe(400);
  });

  it("transfer moves the vehicle, past documents stay with the old customer, audit row written", async () => {
    const w = await world();
    const a = await w.mk("Seller");
    const b = await w.mk("Buyer");
    const v = await w.veh(a.id, "DXB G 1");
    const est = await w.doc("estimate", a.id, v.id);
    const r = await call(w.app, "PATCH", `/api/vehicles/${v.id}`, w.owner, { customerId: b.id });
    expect(r.status).toBe(200);
    expect(r.body.vehicle.customerId).toBe(b.id);
    expect(w.app.db.get<{ customer_id: string; vehicle_id: string }>("SELECT customer_id, vehicle_id FROM documents WHERE id = ?", [est.id])).toEqual({ customer_id: a.id, vehicle_id: v.id });
    expect(JSON.parse(w.audits("vehicle.transfer")[0]!.after)).toEqual({ plate: "DXB G 1", from: a.id, to: b.id });
  });

  it("an open job card left with the old owner after a transfer can still be saved (with its vehicle unchanged)", async () => {
    const w = await world();
    const ahmed = await w.mk("Ahmed");
    const sara = await w.mk("Sara");
    const v = await w.veh(ahmed.id, "DXB A 12345");
    const job = await w.doc("jobcard", ahmed.id, v.id);
    expect((await call(w.app, "PATCH", `/api/vehicles/${v.id}`, w.owner, { customerId: sara.id })).status).toBe(200);
    // The document screen sends the vehicle on every save.
    const saved = await call(w.app, "PATCH", `/api/documents/${job.id}`, w.owner, { vehicleId: v.id, notes: "More", lines: [{ ...LABOUR, unitPriceFils: 20000 }] });
    expect(saved.status).toBe(200);
    expect(saved.body.document.notes).toBe("More");
    // Moving a document onto a vehicle someone else owns is still refused.
    const other = await w.veh(sara.id, "DXB B 2");
    expect((await call(w.app, "PATCH", `/api/documents/${job.id}`, w.owner, { vehicleId: other.id })).status).toBe(400);
  });

  it("archived customer or vehicle can't be used", async () => {
    const w = await world();
    const a = await w.mk("Active");
    const old = await w.mk("Old Co");
    const av = await w.veh(a.id, "DXB H 1");
    const ov = await w.veh(old.id, "DXB H 2");
    await call(w.app, "POST", `/api/customers/${old.id}/archive`, w.owner);
    await call(w.app, "POST", `/api/vehicles/${av.id}/archive`, w.owner);
    const msg = (r: any) => r.body.error ?? r.body.message;
    const newDoc = await call(w.app, "POST", "/api/documents", w.owner, { type: "estimate", customerId: old.id, lines: [LABOUR] });
    expect([newDoc.status, msg(newDoc)]).toEqual([409, "Old Co is archived — restore them first"]);
    const onVehicle = await call(w.app, "POST", "/api/documents", w.owner, { type: "estimate", customerId: a.id, vehicleId: av.id, lines: [LABOUR] });
    expect([onVehicle.status, msg(onVehicle)]).toEqual([409, "DXB H 1 is archived — restore them first"]);
    const toOld = await call(w.app, "PATCH", `/api/vehicles/${av.id}`, w.owner, { customerId: old.id });
    expect([toOld.status, msg(toOld)]).toEqual([409, "Old Co is archived — restore them first"]);
    const fromArchived = await call(w.app, "PATCH", `/api/vehicles/${ov.id}`, w.owner, { customerId: a.id });
    expect(fromArchived.status).toBe(409);
    const newVeh = await call(w.app, "POST", "/api/vehicles", w.owner, { customerId: old.id, plate: "DXB H 3" });
    expect([newVeh.status, msg(newVeh)]).toEqual([409, "Old Co is archived — restore them first"]);
  });

  it("a role without customers.edit gets 403 on each new route", async () => {
    const w = await world();
    const cashier = await addUser(w.app, w.owner, "cashier");
    const c = await w.mk("Any");
    const v = await w.veh(c.id, "DXB J 1");
    for (const [m, u] of [
      ["POST", `/api/customers/${c.id}/archive`], ["POST", `/api/customers/${c.id}/restore`], ["DELETE", `/api/customers/${c.id}`],
      ["POST", `/api/vehicles/${v.id}/archive`], ["POST", `/api/vehicles/${v.id}/restore`], ["DELETE", `/api/vehicles/${v.id}`],
    ] as const) {
      expect((await call(w.app, m, u, cashier)).status, `${m} ${u}`).toBe(403);
    }
  });

  it("a completed job card of an archived customer can't be converted or given an estimate; a credit note still works", async () => {
    const w = await world();
    const c = await w.mk("Closed Co");
    const job = await w.doc("jobcard", c.id);
    w.app.db.run("UPDATE documents SET status = 'completed' WHERE id = ?", [job.id]);
    const inv = await w.doc("invoice", c.id);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/issue`, w.owner)).status).toBe(200);
    expect((await call(w.app, "POST", `/api/customers/${c.id}/archive`, w.owner)).status).toBe(200);
    const msg = (r: any) => r.body.error ?? r.body.message;
    const conv = await call(w.app, "POST", `/api/documents/${job.id}/convert`, w.owner, {});
    expect([conv.status, msg(conv)]).toEqual([409, "Closed Co is archived — restore them first"]);
    const est = await call(w.app, "POST", `/api/documents/${job.id}/estimate`, w.owner, {});
    expect([est.status, msg(est)]).toEqual([409, "Closed Co is archived — restore them first"]);
    const full = (await call(w.app, "GET", `/api/documents/${inv.id}`, w.owner)).body.document;
    const cn = await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Refund", lines: [{ lineId: full.lines[0].id, qty: 1 }] });
    expect(cn.status).toBe(200);
  });
});
