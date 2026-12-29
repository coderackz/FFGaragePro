import { afterEach, expect, it } from "vitest";
import { applyAtCloud, applyAtPc, changesFor, installCapture, localChanges, setState } from "../src/index";
import { call, garageApp, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

/** A sent order of two typed parts, known to a PC and the cloud, which then work apart. */
async function twoPlaces() {
  const A = await garageApp(undefined, { numbers: { next: async () => null, offlineSeries: "P1" } });
  apps.push(A);
  const token = await setUp(A);
  const supplier = (await call(A, "POST", "/api/suppliers", token, { name: "Gulf Parts" })).body.supplier;
  const line = (description: string) => ({ partId: null, description, qty: 2, unitCostFils: 1000 });
  const draft = (await call(A, "POST", "/api/purchase-orders", token, { supplierId: supplier.id, lines: [line("Brake pads"), line("Wiper blades")] })).body.purchaseOrder;
  const po = (await call(A, "PATCH", `/api/purchase-orders/${draft.id}`, token, { status: "sent" })).body.purchaseOrder;
  const C = await garageApp(twin(A.db));
  apps.push(C);
  installCapture(A.db, "local");
  installCapture(C.db, "cloud");
  let pushed = 0;
  let pulled = 0;
  const push = () => {
    const result = applyAtCloud(C.db, "P1", localChanges(A.db, pushed));
    pushed = A.db.get<{ m: number }>("SELECT MAX(seq) AS m FROM change_log")!.m;
    setState(A.db, "last_pushed_seq", String(pushed));
    return result.issues;
  };
  const pull = () => {
    const changes = changesFor(C.db, pulled, "P1");
    pulled = C.db.get<{ m: number | null }>("SELECT MAX(seq) AS m FROM change_log")?.m ?? pulled;
    return applyAtPc(A.db, changes).issues;
  };
  const keepFirst = (app: App) => call(app, "PATCH", `/api/purchase-orders/${po.id}`, token, {
    lines: [{ id: po.lines[0].id, partId: null, description: "Brake pads", qty: 2, unitCostFils: 1000, jobDocumentId: null }],
  });
  const receiveSecond = (app: App) => call(app, "POST", `/api/purchase-orders/${po.id}/receive`, token, { vatFils: 0, lines: [{ poLineId: po.lines[1].id, qty: 2, unitCostFils: 1000 }] });
  const state = (app: App) => ({
    lines: app.db.all("SELECT description, received_qty FROM po_lines WHERE po_id = ? ORDER BY position, description", [po.id]),
    po: app.db.get("SELECT status, net_fils FROM purchase_orders WHERE id = ?", [po.id]),
    delivered: app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM goods_receipt_lines")!.n,
  });
  return { A, C, po, push, pull, keepFirst, receiveSecond, state };
}
const both = {
  lines: [{ description: "Brake pads", received_qty: 0 }, { description: "Wiper blades", received_qty: 2 }],
  po: { status: "part_received", net_fils: 4000 }, delivered: 1,
};
const KEPT = "Wiper blades was taken off PO-P1-00001 on one computer but received on another, so it stays on the order.";

it("a change after sending reaches the other computer", async () => {
  const g = await twoPlaces();
  expect((await g.keepFirst(g.A)).status).toBe(200);
  expect(g.push()).toEqual([]);
  expect(g.C.db.get("SELECT status, net_fils, changed_at IS NOT NULL AS changed FROM purchase_orders WHERE id = ?", [g.po.id])).toEqual({ status: "sent", net_fils: 2000, changed: 1 });
});

it("a part taken off on the PC but received at the cloud stays, on both", async () => {
  const g = await twoPlaces();
  expect((await g.receiveSecond(g.C)).status).toBe(200);
  expect((await g.keepFirst(g.A)).status).toBe(200);
  expect(g.push().map((i) => [i.kind, i.message])).toEqual([["delete_refused", KEPT]]);
  expect(g.state(g.C)).toEqual(both);
  expect(g.pull()).toEqual([]);
  expect(g.state(g.A)).toEqual(both);
});

it("a part taken off at the cloud but received on the PC comes back, on both", async () => {
  const g = await twoPlaces();
  expect((await g.keepFirst(g.C)).status).toBe(200);
  expect((await g.receiveSecond(g.A)).status).toBe(200);
  expect(g.push()).toEqual([]);
  expect(g.C.db.all("SELECT kind, message FROM sync_issues")).toEqual([{ kind: "delete_refused", message: KEPT }]);
  expect(g.state(g.C)).toEqual(both);
  expect(g.pull()).toEqual([]);
  expect(g.state(g.A)).toEqual(both);
});

it("the PC hears of the removal before it has sent its delivery: the part stays there too", async () => {
  const g = await twoPlaces();
  expect((await g.keepFirst(g.C)).status).toBe(200);
  expect((await g.receiveSecond(g.A)).status).toBe(200);
  expect(g.pull()).toEqual([]);
  expect(g.state(g.A)).toEqual(both);
  g.push();
  expect(g.state(g.C)).toEqual(both);
  expect(g.pull()).toEqual([]);
  expect(g.state(g.A)).toEqual(both);
});
