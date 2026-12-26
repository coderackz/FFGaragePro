import { afterEach, describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS as ACC } from "@ffgp/shared";
import { customerBalance, postPending } from "@ffgp/server";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { approveJob } from "../../server/test/helpers";
import { call, createPart, garageApp, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const part = (partId: string, qty = 1) => ({ kind: "part", partId, description: "Oil filter", qty, unitPriceFils: 5000, discountPct: 0 });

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
    // As the cloud does after every push: the books catch up (nothing while they have no start date).
    postPending(C.db);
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

  for (const aFirst of [true, false]) it(`a kept part's write-off is reversed when the conversion wins, and the invoice's parts cost takes every part (${aFirst ? "cancel" : "conversion"} arrives first)`, async () => {
    let filterId = "";
    let padsId = "";
    let jobId = "";
    let keepLine = "";
    const g = await garage(async (app, t) => {
      expect((await call(app, "PUT", "/api/settings/books", t, { startDate: dubaiDate(new Date().toISOString()) })).status).toBe(200);
      filterId = (await createPart(app, t, { partNo: "OF-1", name: "Oil filter" }, { qty: 10, unitCostFils: 2000 })).id;
      padsId = (await createPart(app, t, { partNo: "BP-1", name: "Brake pads" }, { qty: 10, unitCostFils: 3000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1", creditAllowed: true })).body.customer;
      const job = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: c.id, lines: [LABOUR, part(filterId), part(padsId, 2)] })).body.document;
      jobId = job.id;
      keepLine = job.lines[1].id;
      await approveJob(app, t, jobId);
      expect((await call(app, "POST", `/api/documents/${jobId}/step`, t, { step: "start" })).status).toBe(200);
    });
    const { A, B, C, token } = g;
    // P1 cancels, keeping the fitted oil filter (a write-off of 2000); P2 invoices the job.
    expect((await call(A, "POST", `/api/documents/${jobId}/cancel`, token, { remark: "Customer declined", keepLineIds: [keepLine] })).status).toBe(200);
    const inv = (await call(B, "POST", `/api/documents/${jobId}/convert`, token)).body.document;
    g.settle(aFirst);
    expect((await call(B, "POST", `/api/documents/${inv.id}/issue`, token, {})).status).toBe(200);
    g.settle(false);

    const sum = (sql: string, args: string[]) => C.db.get<{ n: number }>(sql, args)!.n;
    const ON = "FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id";
    if (aFirst) expect(sum(`SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'job_cancel' AND source_id = ?`, [jobId])).toBe(2);
    expect(sum(`SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS n ${ON} WHERE e.source_type = 'job_cancel' AND e.source_id = ? AND l.account_id = ?`, [jobId, ACC.stock_adjustments.id])).toBe(0);
    expect(sum(`SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS n FROM journal_lines l WHERE l.account_id = ? AND l.document_id = ?`, [ACC.wip.id, jobId])).toBe(0);
    expect(sum(`SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS n ${ON} WHERE e.source_type = 'cogs' AND e.source_id = ? AND l.account_id = ?`, [inv.id, ACC.cogs_parts.id])).toBe(2000 + 2 * 3000);
    for (const app of [A, B, C]) {
      expect(onHand(app, filterId)).toBe(9);
      expect(onHand(app, padsId)).toBe(8);
    }
    // Posting again posts nothing more.
    expect(postPending(C.db)).toBe(0);
  });

  for (const aFirst of [true, false]) it(`an issued invoice cancelled on both PCs: the first cancel to arrive stands (${aFirst ? "P1" : "P2"} first)`, async () => {
    let invId = "";
    let customerId = "";
    const g = await garage(async (app, t) => {
      customerId = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1", creditAllowed: true })).body.customer.id;
      invId = (await call(app, "POST", "/api/documents", t, { type: "invoice", customerId, lines: [LABOUR] })).body.document.id;
      expect((await call(app, "POST", `/api/documents/${invId}/issue`, t, {})).status).toBe(200);
    });
    const { A, B, C, token } = g;
    const atA = await call(A, "POST", `/api/documents/${invId}/cancel`, token, { remark: "From P1" });
    await new Promise((r) => setTimeout(r, 5));
    const atB = await call(B, "POST", `/api/documents/${invId}/cancel`, token, { remark: "From P2" });
    expect([atA.status, atB.status]).toEqual([200, 200]);
    g.settle(aFirst);

    const [winner, loser, loserCode] = aFirst ? [A, B, "P2"] : [B, A, "P1"];
    const stood = { ...doc(winner, invId) };
    expect(stood.cancel_remark).toBe(aFirst ? "From P1" : "From P2");
    for (const app of [A, B, C]) expect(doc(app, invId)).toEqual(stood);
    const number = C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [invId])!.number;
    // The losing PC's own credit note, from its cancel.
    const loserCn = (aFirst ? atB : atA).body.document.cancelledBy.creditNote as string;
    expect(issues(C).map((i) => [i.kind, i.message, i.for_device])).toEqual([
      ["cancel_dropped", `${number} was already cancelled on another PC, so it wasn't cancelled again. ${loserCn} still stands, so Ahmed has been credited twice — check their balance and the drawer.`, loserCode],
    ]);
    // The invoice names the credit note of the cancel that stood, everywhere.
    const cancelledBy = async (app: App) => (await call(app, "GET", `/api/documents/${invId}`, token)).body.document.cancelledBy;
    const winnerCn = (await cancelledBy(winner)).creditNote;
    expect(await cancelledBy(loser)).toEqual({ creditNote: winnerCn });
    expect(await cancelledBy(C)).toEqual({ creditNote: winnerCn });
    // Known: both credit notes stand (sync has no over-credit rule: two credit notes over one invoice both count), so
    // the customer is credited twice until the Owner deals with the second one.
    expect(C.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note' AND source_id = ?", [invId])!.n).toBe(2);
    const gross = C.db.get<{ gross_fils: number }>("SELECT gross_fils FROM documents WHERE id = ?", [invId])!.gross_fils;
    for (const app of [A, B, C]) expect(customerBalance(app.db, customerId).balanceFils).toBe(-gross);
  });

  it("a draft invoice cancelled and its job card invoiced again on one PC: the new invoice stays linked and stock is taken once", async () => {
    let partId = "";
    let jobId = "";
    let inv1 = "";
    const g = await garage(async (app, t) => {
      expect((await call(app, "PUT", "/api/settings/books", t, { startDate: dubaiDate(new Date().toISOString()) })).status).toBe(200);
      partId = (await createPart(app, t, {}, { qty: 10, unitCostFils: 2000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1", creditAllowed: true })).body.customer;
      jobId = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: c.id, lines: [LABOUR, part(partId)] })).body.document.id;
      await approveJob(app, t, jobId);
      inv1 = (await call(app, "POST", `/api/documents/${jobId}/convert`, t)).body.document.id;
    });
    const { A, B, C, token, syncA, syncB } = g;
    expect((await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong lines" })).status).toBe(200);
    const inv2 = (await call(A, "POST", `/api/documents/${jobId}/convert`, token)).body.document.id;
    expect((await call(A, "POST", `/api/documents/${inv2}/issue`, token, {})).status).toBe(200);
    const { pushed } = syncA();
    syncB();
    expect(pushed.issues).toEqual([]);
    expect(issues(C)).toEqual([]);
    for (const app of [A, B, C]) {
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [inv2])).toEqual({ source_id: jobId });
      expect(doc(app, jobId).status).toBe("converted");
      expect(doc(app, inv1)).toMatchObject({ status: "draft", cancelled_from: "draft" });
      expect(onHand(app, partId)).toBe(9);
    }
    // The job's work in progress became the new invoice's parts cost.
    const sum = (sql: string, args: string[]) => C.db.get<{ n: number }>(sql, args)!.n;
    expect(sum("SELECT COALESCE(SUM(debit_fils - credit_fils), 0) AS n FROM journal_lines WHERE account_id = ? AND document_id = ?", [ACC.wip.id, jobId])).toBe(0);
    expect(sum(`SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS n FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE e.source_type = 'cogs' AND e.source_id = ? AND l.account_id = ?`, [inv2, ACC.cogs_parts.id])).toBe(2000);
  });

  for (const aFirst of [true, false]) it(`P1 cancels a draft invoice and invoices the job card again while P2 issues the first one: the issued invoice stands (${aFirst ? "P1" : "P2"} first)`, async () => {
    let partId = "";
    let jobId = "";
    let inv1 = "";
    const g = await garage(async (app, t) => {
      partId = (await createPart(app, t, {}, { qty: 10, unitCostFils: 2000 })).id;
      const c = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1", creditAllowed: true })).body.customer;
      jobId = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: c.id, lines: [LABOUR, part(partId)] })).body.document.id;
      await approveJob(app, t, jobId);
      inv1 = (await call(app, "POST", `/api/documents/${jobId}/convert`, t)).body.document.id;
    });
    const { A, B, C, token } = g;
    expect((await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong lines" })).status).toBe(200);
    const inv2 = (await call(A, "POST", `/api/documents/${jobId}/convert`, token)).body.document.id;
    expect((await call(B, "POST", `/api/documents/${inv1}/issue`, token, {})).status).toBe(200);
    g.settle(aFirst);

    const number = (id: string) => C.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [id])!.number;
    expect(issues(C, "apply_failed")).toEqual([]);
    const row = (app: App, id: string) => app.db.get("SELECT number, status, source_id, cancelled_at FROM documents WHERE id = ?", [id]);
    for (const app of [A, B, C]) {
      // The tax invoice P2 issued stands, linked to the job card; P1's second invoice is kept, unlinked.
      expect(doc(app, inv1)).toEqual({ status: "issued", ...NOT_CANCELLED });
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [inv1])).toEqual({ source_id: jobId });
      expect(app.db.get("SELECT status, source_id FROM documents WHERE id = ?", [inv2])).toEqual({ status: "draft", source_id: null });
      expect(doc(app, jobId).status).toBe("converted");
      expect(onHand(app, partId)).toBe(9);
      expect(row(app, inv1)).toEqual(row(C, inv1));
      expect(row(app, inv2)).toEqual(row(C, inv2));
    }
    // Both explain themselves to P1 (in either order): its cancel didn't stand, and its new invoice is no longer the job card's.
    expect(issues(C).map((i) => [i.kind, i.row_id, i.message, i.for_device]).sort()).toEqual([
      ["cancel_dropped", inv1, `${number(inv1)} was issued on another PC, so it wasn't cancelled.`, "P1"],
      ["unique_rename", inv2, `${number(jobId)} was converted in two places, to ${number(inv1)} and ${number(inv2)}. Both are kept; ${number(inv2)} is no longer linked to ${number(jobId)}.`, "P1"],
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

  it("delete vs an edit then a job card: archived instead, every copy the same (delete arrives first)", async () => {
    let customerId = "";
    let vehicleId = "";
    const g = await garage(async (app, t) => {
      customerId = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer.id;
      vehicleId = (await call(app, "POST", "/api/vehicles", t, { customerId, plate: "DXB A 1" })).body.vehicle.id;
    });
    const { A, B, C, token } = g;
    expect((await call(A, "DELETE", `/api/customers/${customerId}`, token)).status).toBe(200);
    g.syncA();
    expect((await call(B, "PATCH", `/api/customers/${customerId}`, token, { phone: "050 9" })).status).toBe(200);
    expect((await call(B, "PATCH", `/api/vehicles/${vehicleId}`, token, { colour: "White" })).status).toBe(200);
    expect((await call(B, "POST", "/api/documents", token, { type: "jobcard", customerId, vehicleId, lines: [LABOUR] })).status).toBe(200);
    g.settle(false);

    const kept = (app: App) => [
      app.db.get("SELECT * FROM customers WHERE id = ?", [customerId]),
      app.db.get("SELECT * FROM vehicles WHERE id = ?", [vehicleId]),
    ];
    expect(kept(C)[0]).toMatchObject({ phone: "050 9", archived_at: expect.any(String) });
    expect(kept(C)[1]).toMatchObject({ colour: "White", archived_at: expect.any(String) });
    expect(kept(A)).toEqual(kept(C));
    expect(kept(B)).toEqual(kept(C));
    for (const app of [A, B, C]) expect(issues(app, "apply_failed")).toEqual([]);
    expect(issues(C).map((i) => [i.kind, i.table_name, i.for_device]).sort()).toEqual([
      ["delete_archived", "customers", "P1"],
      ["delete_archived", "vehicles", "P1"],
    ]);
    // The deletes are no longer sent on.
    expect(C.db.get("SELECT 1 FROM change_log WHERE op = 'delete' AND table_name IN ('customers', 'vehicles')")).toBeUndefined();
  });

  it("a delete with no conflict still deletes the customer and their vehicle everywhere", async () => {
    let customerId = "";
    let vehicleId = "";
    const g = await garage(async (app, t) => {
      customerId = (await call(app, "POST", "/api/customers", t, { name: "Ahmed", phone: "050 1" })).body.customer.id;
      vehicleId = (await call(app, "POST", "/api/vehicles", t, { customerId, plate: "DXB A 1" })).body.vehicle.id;
    });
    const { A, B, C, token } = g;
    expect((await call(A, "DELETE", `/api/customers/${customerId}`, token)).status).toBe(200);
    g.settle(true);
    for (const app of [A, B, C]) {
      expect(app.db.get("SELECT 1 FROM customers WHERE id = ?", [customerId])).toBeUndefined();
      expect(app.db.get("SELECT 1 FROM vehicles WHERE id = ?", [vehicleId])).toBeUndefined();
      expect(issues(app)).toEqual([]);
    }
  });
});
