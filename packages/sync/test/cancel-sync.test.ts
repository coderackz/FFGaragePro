import { afterEach, describe, expect, it } from "vitest";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { approveJob } from "../../server/test/helpers";
import { call, createPart, garageApp, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const part = (partId: string) => ({ kind: "part", partId, description: "Oil filter", qty: 1, unitPriceFils: 5000, discountPct: 0 });

/** Two offline PCs (P1, P2) of one garage and its cloud, all copies of the same data, capture on each. */
async function garage(seed?: (app: App, token: string) => Promise<void>) {
  const A = await garageApp(undefined, { numbers: { next: async () => null, offlineSeries: "P1" } });
  apps.push(A);
  const token = await setUp(A);
  await seed?.(A, token);
  const B = await garageApp(twin(A.db), { numbers: { next: async () => null, offlineSeries: "P2" } });
  const C = await garageApp(twin(A.db));
  apps.push(B, C);
  installCapture(A.db, "local");
  installCapture(B.db, "local");
  installCapture(C.db, "cloud");
  const pull = (pc: App, code: string) => applyAtPc(pc.db, changesFor(C.db, Number(getState(pc.db, "last_pulled_seq") ?? 0), code));
  /** One PC pushes its changes to the cloud, then pulls everything else. */
  const sync = (pc: App, code: string) => {
    const entries = localChanges(pc.db, Number(getState(pc.db, "last_pushed_seq") ?? 0));
    const pushed = applyAtCloud(C.db, code, entries);
    if (entries.length) setState(pc.db, "last_pushed_seq", String(entries.at(-1)!.seq));
    return { pushed, pulled: pull(pc, code) };
  };
  const syncA = () => sync(A, "P1");
  const syncB = () => sync(B, "P2");
  /** Both orders of arrival: `first` reaches the cloud before the other, then everyone catches up. */
  const settle = (aFirst: boolean) => {
    const [first, second] = aFirst ? [syncA, syncB] : [syncB, syncA];
    first();
    second();
    first();
    second();
  };
  return { A, B, C, token, syncA, syncB, settle, pullB: () => pull(B, "P2") };
}

type Doc = { status: string; cancelled_at: string | null; cancelled_by: string | null; cancel_remark: string | null; cancelled_from: string | null };
const doc = (app: App, id: string) =>
  app.db.get<Doc>("SELECT status, cancelled_at, cancelled_by, cancel_remark, cancelled_from FROM documents WHERE id = ?", [id])!;
const onHand = (app: App, partId: string) => app.db.get<{ on_hand: number }>("SELECT on_hand FROM parts WHERE id = ?", [partId])!.on_hand;
const issues = (app: App, kind?: string) =>
  app.db.all<{ kind: string; table_name: string; row_id: string; message: string; for_device: string | null }>(
    `SELECT kind, table_name, row_id, message, for_device FROM sync_issues ${kind ? "WHERE kind = ?" : ""} ORDER BY rowid`, kind ? [kind] : [],
  );
const NOT_CANCELLED = { cancelled_at: null, cancelled_by: null, cancel_remark: null, cancelled_from: null };
const cancel = (app: App, token: string, id: string) => call(app, "POST", `/api/documents/${id}/cancel`, token, { remark: "Customer declined" });

describe("cancel conflicts refereed by the cloud", () => {
  /**
   * A draft invoice made from a job card: P1 cancels it (which sends the job card back to Completed), P2 issues it.
   * The issue wins whichever arrives first; the job card stays invoiced and the stock is taken once.
   */
  async function cancelVsIssue(aFirst: boolean) {
    let partId = "";
    let jobId = "";
    let invId = "";
    const g = await garage(async (app, t) => {
      partId = (await createPart(app, t, {}, { qty: 10, unitCostFils: 2000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer;
      jobId = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: c.id, lines: [LABOUR, part(partId)] })).body.document.id;
      await approveJob(app, t, jobId);
      invId = (await call(app, "POST", `/api/documents/${jobId}/convert`, t)).body.document.id;
    });
    const { A, B, C, token } = g;
    expect((await cancel(A, token, invId)).status).toBe(200);
    expect(doc(A, jobId).status).toBe("completed");
    expect((await call(B, "POST", `/api/documents/${invId}/issue`, token, {})).status).toBe(200);
    g.settle(aFirst);

    const number = C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [invId])!.number;
    for (const app of [A, B, C]) {
      expect(doc(app, invId)).toEqual({ status: "issued", ...NOT_CANCELLED });
      expect(doc(app, jobId).status).toBe("converted");
      expect(onHand(app, partId)).toBe(9);
    }
    expect(issues(C)).toEqual([
      { kind: "cancel_dropped", table_name: "documents", row_id: invId, message: `${number} was issued on another PC, so it wasn't cancelled.`, for_device: "P1" },
    ]);
    // The PC whose cancel didn't stand hears of it; the one that issued has nothing to hear.
    expect(issues(B)).toEqual([]);
  }

  it("cancel vs issued elsewhere: the issue wins", async () => {
    await cancelVsIssue(true);
  });

  it("issued then cancel arrives: dropped with an issue", async () => {
    await cancelVsIssue(false);
  });

  for (const aFirst of [true, false]) it(`job card cancelled on PC1, converted on PC2: conversion wins and stock is taken again (${aFirst ? "cancel" : "conversion"} arrives first)`, async () => {
    let partId = "";
    let jobId = "";
    const g = await garage(async (app, t) => {
      partId = (await createPart(app, t, {}, { qty: 10, unitCostFils: 2000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer;
      jobId = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: c.id, lines: [LABOUR, part(partId)] })).body.document.id;
      await approveJob(app, t, jobId);
    });
    const { A, B, C, token } = g;
    expect(onHand(A, partId)).toBe(9);
    expect((await cancel(A, token, jobId)).status).toBe(200);
    expect(onHand(A, partId)).toBe(10);
    const inv = (await call(B, "POST", `/api/documents/${jobId}/convert`, token)).body.document;
    g.settle(aFirst);

    const number = C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [jobId])!.number;
    for (const app of [A, B, C]) {
      expect(doc(app, jobId)).toEqual({ status: "converted", ...NOT_CANCELLED });
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [inv.id])).toEqual({ source_id: jobId });
      expect(onHand(app, partId)).toBe(9);
    }
    expect(issues(C)).toEqual([
      { kind: "cancel_dropped", table_name: "documents", row_id: jobId, message: `${number} was converted on another PC, so it wasn't cancelled.`, for_device: "P1" },
    ]);
    // Issuing the invoice later takes nothing more.
    expect((await call(B, "POST", `/api/documents/${inv.id}/issue`, token, {})).status).toBe(200);
    g.settle(false);
    for (const app of [A, B, C]) expect(onHand(app, partId)).toBe(9);
  });

  for (const aFirst of [true, false]) it(`estimate cancelled on PC1, converted on PC2: the conversion wins (${aFirst ? "cancel" : "conversion"} arrives first)`, async () => {
    let estId = "";
    const g = await garage(async (app, t) => {
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer;
      estId = (await call(app, "POST", "/api/documents", t, { type: "estimate", customerId: c.id, lines: [LABOUR] })).body.document.id;
    });
    const { A, B, C, token } = g;
    expect((await cancel(A, token, estId)).status).toBe(200);
    const job = (await call(B, "POST", `/api/documents/${estId}/convert`, token)).body.document;
    g.settle(aFirst);

    const number = C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [estId])!.number;
    for (const app of [A, B, C]) {
      expect(doc(app, estId)).toEqual({ status: "converted", ...NOT_CANCELLED });
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [job.id])).toEqual({ source_id: estId });
    }
    expect(issues(C).map((i) => [i.kind, i.message, i.for_device])).toEqual([
      ["cancel_dropped", `${number} was converted on another PC, so it wasn't cancelled.`, "P1"],
    ]);
  });

  it("issued invoice cancel syncs with its credit note", async () => {
    let partId = "";
    let invId = "";
    const g = await garage(async (app, t) => {
      partId = (await createPart(app, t, {}, { qty: 10, unitCostFils: 2000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer;
      invId = (await call(app, "POST", "/api/documents", t, { type: "invoice", customerId: c.id, lines: [LABOUR, part(partId)] })).body.document.id;
      expect((await call(app, "POST", `/api/documents/${invId}/issue`, t, {})).status).toBe(200);
    });
    const { A, B, C, token, syncA, syncB } = g;
    expect(onHand(A, partId)).toBe(9);
    expect((await cancel(A, token, invId)).status).toBe(200);
    const { pushed } = syncA();
    syncB();
    expect(pushed.issues).toEqual([]);

    const cancelled = doc(A, invId);
    expect(cancelled).toMatchObject({ cancel_remark: "Customer declined", cancelled_from: "issued" });
    const creditNote = (app: App) =>
      app.db.get<{ id: string; status: string; gross_fils: number; lines: number }>(
        "SELECT id, status, gross_fils, (SELECT COUNT(*) FROM document_lines WHERE document_id = d.id) AS lines FROM documents d WHERE type = 'credit_note' AND source_id = ?",
        [invId],
      );
    for (const app of [B, C]) {
      expect(doc(app, invId)).toEqual(cancelled);
      expect(creditNote(app)).toEqual(creditNote(A));
      expect(app.db.get("SELECT credited_fils, gross_fils FROM documents WHERE id = ?", [invId])).toEqual(
        A.db.get("SELECT credited_fils, gross_fils FROM documents WHERE id = ?", [invId]),
      );
      expect(onHand(app, partId)).toBe(10);
    }
    expect(creditNote(C)).toMatchObject({ status: "issued", lines: 2 });
    expect(issues(C)).toEqual([]);
    // And the screens say so: cancelled, credited by its credit note.
    const shown = (await call(B, "GET", `/api/documents/${invId}`, token)).body.document;
    expect(shown.cancelled).toMatchObject({ remark: "Customer declined" });
    expect(shown.cancelledBy).toEqual({ creditNote: C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [creditNote(C)!.id])!.number });
  });
});

describe("delete conflicts refereed by the cloud", () => {
  for (const aFirst of [true, false]) it(`delete vs new job card: archived instead (${aFirst ? "delete" : "job card"} arrives first)`, async () => {
    let customerId = "";
    let vehicleId = "";
    const g = await garage(async (app, t) => {
      customerId = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer.id;
      vehicleId = (await call(app, "POST", "/api/vehicles", t, { customerId, plate: "DXB A 1" })).body.vehicle.id;
      await call(app, "POST", `/api/customers/${customerId}/contacts`, t, { name: "Ali" });
    });
    const { A, B, C, token } = g;
    expect((await call(A, "DELETE", `/api/customers/${customerId}`, token)).status).toBe(200);
    const job = await call(B, "POST", "/api/documents", token, { type: "jobcard", customerId, vehicleId, odometer: 42000, lines: [LABOUR] });
    expect(job.status).toBe(200);
    g.settle(aFirst);

    for (const app of [A, B, C]) {
      const cust = app.db.get<{ name: string; archived_at: string | null }>("SELECT name, archived_at FROM customers WHERE id = ?", [customerId]);
      expect(cust).toMatchObject({ name: "Ahmed", archived_at: expect.any(String) });
      const veh = app.db.get<{ plate: string; archived_at: string | null; odometer: number }>("SELECT plate, archived_at, odometer FROM vehicles WHERE id = ?", [vehicleId]);
      expect(veh).toMatchObject({ plate: "DXB A 1", archived_at: expect.any(String), odometer: 42000 });
      expect(app.db.get("SELECT customer_id, vehicle_id FROM documents WHERE id = ?", [job.body.document.id])).toEqual({ customer_id: customerId, vehicle_id: vehicleId });
      expect(app.db.all("SELECT 1 FROM document_lines WHERE document_id = ?", [job.body.document.id])).toHaveLength(1);
      expect(issues(app, "apply_failed")).toEqual([]);
    }
    // Every copy agrees on the records it kept.
    const kept = (app: App) => [
      app.db.get("SELECT * FROM customers WHERE id = ?", [customerId]),
      app.db.get("SELECT * FROM vehicles WHERE id = ?", [vehicleId]),
    ];
    expect(kept(A)).toEqual(kept(C));
    expect(kept(B)).toEqual(kept(C));
    expect(issues(C).map((i) => [i.kind, i.table_name, i.row_id, i.message, i.for_device]).sort()).toEqual([
      ["delete_archived", "customers", customerId, "Ahmed was deleted on P1 but has work from another PC, so it was archived instead.", "P1"],
      ["delete_archived", "vehicles", vehicleId, "DXB A 1 was deleted on P1 but has work from another PC, so it was archived instead.", "P1"],
    ]);
  });

  it("a PC that hears of the delete before its new job card has gone up keeps the customer, archived", async () => {
    let customerId = "";
    let vehicleId = "";
    const g = await garage(async (app, t) => {
      customerId = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer.id;
      vehicleId = (await call(app, "POST", "/api/vehicles", t, { customerId, plate: "DXB A 1" })).body.vehicle.id;
    });
    const { A, B, C, token } = g;
    expect((await call(A, "DELETE", `/api/customers/${customerId}`, token)).status).toBe(200);
    g.syncA();
    // P2 makes a job card while its sync is pulling (after it pushed): the delete arrives before the job card goes up.
    expect((await call(B, "POST", "/api/documents", token, { type: "jobcard", customerId, vehicleId, lines: [LABOUR] })).status).toBe(200);
    expect(g.pullB().issues).toEqual([]);
    expect(B.db.get("SELECT archived_at IS NOT NULL AS archived FROM customers WHERE id = ?", [customerId])).toEqual({ archived: 1 });
    g.settle(false);
    for (const app of [A, B, C]) {
      expect(app.db.get("SELECT archived_at IS NOT NULL AS archived FROM customers WHERE id = ?", [customerId])).toEqual({ archived: 1 });
      expect(app.db.get("SELECT archived_at IS NOT NULL AS archived FROM vehicles WHERE id = ?", [vehicleId])).toEqual({ archived: 1 });
      expect(issues(app, "apply_failed")).toEqual([]);
    }
    expect(B.db.get("SELECT * FROM customers WHERE id = ?", [customerId])).toEqual(C.db.get("SELECT * FROM customers WHERE id = ?", [customerId]));
  });
});
