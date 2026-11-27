import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { Db } from "../src/db";
import { addUser, call, createPart, makeApp, onHand, setUp, tempDir } from "./helpers";

const labour = (description: string, unitPriceFils = 10000) => ({ kind: "labour", description, qty: 1, unitPriceFils, discountPct: 0 });

async function world(belowZero?: "block") {
  const app = await makeApp();
  const owner = await setUp(app);
  const accountant = await addUser(app, owner, "accountant");
  const advisor = await addUser(app, owner, "advisor");
  if (belowZero) await call(app, "PUT", "/api/settings/inventory", owner, { belowZero });
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed", phone: "0501112222" })).body.customer;
  const filter = await createPart(app, owner, {}, { qty: 5, unitCostFils: 2000 });
  const filterLine = (qty = 2) => ({ kind: "part", description: "Oil filter", qty, unitPriceFils: 3500, discountPct: 0, partId: filter.id });
  const jobCard = async (lines: unknown[]) =>
    (await call(app, "POST", "/api/documents", advisor, { type: "jobcard", customerId: customer.id, lines })).body.document;
  const doc = async (id: string) => (await call(app, "GET", `/api/documents/${id}`, owner)).body.document;
  const approve = (id: string, body: Record<string, unknown> = {}, token = accountant) =>
    call(app, "POST", `/api/documents/${id}/approve`, token, { via: "in_person", byName: "Ahmed", declined: [], ...body });
  const step = (id: string, s: string, note?: string, token = advisor) => call(app, "POST", `/api/documents/${id}/step`, token, { step: s, ...(note ? { note } : {}) });
  const stock = () => onHand(app, owner, filter.id);
  return { app, owner, accountant, advisor, customer, filter, filterLine, jobCard, doc, approve, step, stock };
}

describe("job card steps", () => {
  it("a new job card is Open and takes no stock; recording the walk-in's approval makes it Approved and takes it", async () => {
    const { jobCard, approve, doc } = await world();
    const jc = await jobCard([labour("Oil change")]);
    expect(jc.status).toBe("open");
    const res = await approve(jc.id, { byName: "Ahmed", note: "Agreed at the counter" });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "approved", approval: { via: "in_person", byName: "Ahmed", note: "Agreed at the counter", recordedBy: "accountant user" } });
    expect((await doc(jc.id)).status).toBe("approved");
  });

  it("shelf parts leave stock only from Approved", async () => {
    const { jobCard, approve, stock, filterLine, app, advisor } = await world();
    const jc = await jobCard([filterLine(2)]);
    expect(await stock()).toBe(5);
    // Editing an Open job card still takes nothing.
    await call(app, "PUT", `/api/documents/${jc.id}/lines`, advisor, { lines: [filterLine(3)] });
    expect(await stock()).toBe(5);
    await approve(jc.id);
    expect(await stock()).toBe(2);
    // From Approved on, its lines take stock as they change.
    await call(app, "PUT", `/api/documents/${jc.id}/lines`, advisor, { lines: [filterLine(1)] });
    expect(await stock()).toBe(4);
  });

  it("the estimate's approval approves its job card and takes the stock, even past zero with Block on", async () => {
    const { app, accountant, jobCard, filterLine, stock, doc } = await world("block");
    const jc = await jobCard([filterLine(7)]);
    expect(jc.status).toBe("open");
    const est = (await call(app, "POST", `/api/documents/${jc.id}/estimate`, accountant, {})).body.document;
    const res = await call(app, "POST", `/api/documents/${est.id}/approve`, accountant, { via: "phone", byName: "Ahmed", declined: [] });
    expect(res.status).toBe(200);
    expect((await doc(jc.id)).status).toBe("approved");
    expect(await stock()).toBe(-2);
  });

  it("a job card with an estimate is approved through the estimate", async () => {
    const { app, accountant, jobCard, approve } = await world();
    const jc = await jobCard([labour("Oil change")]);
    const est = (await call(app, "POST", `/api/documents/${jc.id}/estimate`, accountant, {})).body.document;
    const res = await approve(jc.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`Record the approval on ${est.number}`);
  });

  it("goes Approved → In progress → QC → Completed, with who passed QC and when", async () => {
    const { jobCard, approve, step } = await world();
    const jc = await jobCard([labour("Oil change")]);
    expect((await step(jc.id, "start")).body.error).toBe(`${jc.number} isn't approved yet`);
    await approve(jc.id);
    expect((await step(jc.id, "ready_for_qc")).status).toBe(409);
    expect((await step(jc.id, "start")).body.document.status).toBe("in_progress");
    expect((await step(jc.id, "ready_for_qc")).body.document.status).toBe("qc");
    const failed = await step(jc.id, "qc_failed");
    expect(failed.status).toBe(400);
    expect(failed.body.error).toBe("Say what needs fixing");
    const back = (await step(jc.id, "qc_failed", "Oil drain plug weeping")).body.document;
    expect(back).toMatchObject({ status: "in_progress", qc: { result: "failed", note: "Oil drain plug weeping", by: "advisor user" } });
    await step(jc.id, "ready_for_qc");
    const done = (await step(jc.id, "qc_passed", "Test drive OK")).body.document;
    expect(done).toMatchObject({ status: "completed", qc: { result: "passed", note: "Test drive OK", by: "advisor user" } });
    expect(done.qc.at).toBeTruthy();
    const reopened = (await step(jc.id, "reopen")).body.document;
    expect(reopened).toMatchObject({ status: "in_progress", qc: null });
  });

  it("each step is in the activity log", async () => {
    const { app, owner, jobCard, approve, step } = await world();
    const jc = await jobCard([labour("Oil change")]);
    await approve(jc.id);
    await step(jc.id, "start");
    const log = (await call(app, "GET", "/api/audit", owner)).body;
    const entries = (log.entries ?? log.items ?? log) as { action: string }[];
    expect(entries.map((e) => e.action)).toContain("job.start");
  });

  it("the status can't be set by hand on a job card any more", async () => {
    const { app, advisor, jobCard } = await world();
    const jc = await jobCard([labour("Oil change")]);
    const res = await call(app, "PATCH", `/api/documents/${jc.id}`, advisor, { status: "completed" });
    expect(res.status).toBe(400);
  });

  it("a job card from an approved estimate starts Approved with its stock taken; from one not approved, Open", async () => {
    const { app, accountant, customer, filterLine, stock } = await world();
    const make = async () => (await call(app, "POST", "/api/documents", accountant, { type: "estimate", customerId: customer.id, lines: [filterLine(1)] })).body.document;
    const a = await make();
    await call(app, "POST", `/api/documents/${a.id}/approve`, accountant, { via: "phone", byName: "Ahmed", declined: [] });
    const fromApproved = (await call(app, "POST", `/api/documents/${a.id}/convert`, accountant, {})).body.document;
    expect(fromApproved.status).toBe("approved");
    expect(await stock()).toBe(4);
    const b = await make();
    const fromDraft = (await call(app, "POST", `/api/documents/${b.id}/convert`, accountant, {})).body.document;
    expect(fromDraft.status).toBe("open");
    expect(await stock()).toBe(4);
    // Its estimate is converted and can't be approved any more: the approval is recorded on the job card.
    const res = await call(app, "POST", `/api/documents/${fromDraft.id}/approve`, accountant, { via: "phone", byName: "Ahmed", declined: [] });
    expect(res.status).toBe(200);
    expect(res.body.document.status).toBe("approved");
    expect(await stock()).toBe(3);
  });

  it("an Open job card invoiced straight away takes its stock when the invoice is issued", async () => {
    const { app, owner, jobCard, filterLine, stock } = await world();
    const jc = await jobCard([filterLine(2)]);
    const inv = (await call(app, "POST", `/api/documents/${jc.id}/convert`, owner, {})).body.document;
    expect(await stock()).toBe(5);
    const issued = await call(app, "POST", `/api/documents/${inv.id}/issue`, owner, {});
    expect(issued.status).toBe(200);
    expect(await stock()).toBe(3);
  });
});

describe("migration 32", () => {
  it("Open job cards from before become Approved (they already took their stock); others keep their status", async () => {
    const file = join(tempDir(), "garage.db");
    const old = new Db(file, { migrateTo: 31 });
    const t = new Date().toISOString();
    old.run("INSERT INTO customers (id, kind, name, created_at, updated_at) VALUES ('c1','individual','A',?,?)", [t, t]);
    const insert = (id: string, type: string, status: string, seq: number) =>
      old.run("INSERT INTO documents (id, type, seq, number, status, customer_id, created_at, updated_at) VALUES (?,?,?,?,?,'c1',?,?)", [id, type, seq, `${type}-${seq}`, status, t, t]);
    insert("j1", "jobcard", "open", 1);
    insert("j2", "jobcard", "in_progress", 2);
    insert("e1", "estimate", "draft", 1);
    old.close();
    const db = new Db(file);
    try {
      expect(db.all("SELECT id, status FROM documents ORDER BY id")).toEqual([
        { id: "e1", status: "draft" }, { id: "j1", status: "approved" }, { id: "j2", status: "in_progress" },
      ]);
    } finally {
      db.close();
    }
  });
});
