import { afterEach, describe, expect, it } from "vitest";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { call, garageApp, onHand, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

describe("job card steps across computers", () => {
  it("an Open job card takes no stock anywhere; its approval at the cloud takes it once, everywhere; QC travels", async () => {
    const A = await garageApp(undefined, { numbers: { next: async () => null, offlineSeries: "P1" } });
    apps.push(A);
    const token = await setUp(A);
    const filter = (await call(A, "POST", "/api/parts", token, { partNo: "OF-1", name: "Oil filter", stocked: true, sellPriceFils: 3500 })).body.part;
    await call(A, "POST", `/api/parts/${filter.id}/adjustments`, token, { reason: "opening", qty: 5, unitCostFils: 2000 });
    const customer = (await call(A, "POST", "/api/customers", token, { kind: "individual", name: "Ali" })).body.customer;
    const C = await garageApp(twin(A.db));
    apps.push(C);
    installCapture(A.db, "local");
    installCapture(C.db, "cloud");
    const sync = () => {
      const entries = localChanges(A.db, Number(getState(A.db, "last_pushed_seq") ?? 0));
      const result = applyAtCloud(C.db, "P1", entries);
      if (entries.length) setState(A.db, "last_pushed_seq", String(entries.at(-1)!.seq));
      applyAtPc(A.db, changesFor(C.db, Number(getState(A.db, "last_pulled_seq") ?? 0), "P1"));
      return result;
    };
    const jc = (await call(A, "POST", "/api/documents", token, {
      type: "jobcard", customerId: customer.id, lines: [{ kind: "part", partId: filter.id, description: "Oil filter", qty: 2, unitPriceFils: 3500, discountPct: 0 }],
    })).body.document;
    expect(sync().issues).toEqual([]);
    expect([await onHand(A, token, filter.id), await onHand(C, token, filter.id)]).toEqual([5, 5]);
    // Approved in the browser (at the cloud): the stock leaves there, and the PC hears of it.
    expect((await call(C, "POST", `/api/documents/${jc.id}/approve`, token, { via: "phone", byName: "Ali", declined: [] })).status).toBe(200);
    expect(sync().issues).toEqual([]);
    sync();
    expect([await onHand(A, token, filter.id), await onHand(C, token, filter.id)]).toEqual([3, 3]);
    // Steps and QC on the PC reach the cloud.
    for (const step of ["start", "ready_for_qc"]) expect((await call(A, "POST", `/api/documents/${jc.id}/step`, token, { step })).status).toBe(200);
    expect((await call(A, "POST", `/api/documents/${jc.id}/step`, token, { step: "qc_passed", note: "Road test OK" })).status).toBe(200);
    expect(sync().issues).toEqual([]);
    const seen = (await call(C, "GET", `/api/documents/${jc.id}`, token)).body.document;
    expect(seen).toMatchObject({ status: "completed", qc: { result: "passed", note: "Road test OK" } });
    expect([await onHand(A, token, filter.id), await onHand(C, token, filter.id)]).toEqual([3, 3]);
  });
});
