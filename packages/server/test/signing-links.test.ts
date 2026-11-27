import { describe, expect, it } from "vitest";
import { addUser, call, createPart, makeApp, onHand, setUp } from "./helpers";

const labour = (description: string, unitPriceFils: number) => ({ kind: "labour", description, qty: 1, unitPriceFils, discountPct: 0 });
const SIGNATURE = `data:image/png;base64,${"iVBORw0KGgo".repeat(10)}`;

async function world(start = Date.parse("2026-11-27T08:00:00.000Z")) {
  let t = start;
  const app = await makeApp(undefined, { now: () => t });
  const owner = await setUp(app);
  const accountant = await addUser(app, owner, "accountant");
  const advisor = await addUser(app, owner, "advisor");
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed", phone: "0501112222" })).body.customer;
  const filter = await createPart(app, owner, {}, { qty: 5, unitCostFils: 2000 });
  const jc = (await call(app, "POST", "/api/documents", advisor, {
    type: "jobcard", customerId: customer.id,
    lines: [labour("Brake pads fitting", 0), { kind: "part", description: "Oil filter", qty: 2, unitPriceFils: 0, discountPct: 0, partId: filter.id }, labour("AC re-gas", 0)],
  })).body.document;
  const est = (await call(app, "POST", `/api/documents/${jc.id}/estimate`, accountant, {})).body.document;
  await call(app, "PUT", `/api/documents/${est.id}/lines`, accountant, {
    lines: [labour("Brake pads fitting", 15000), { kind: "part", description: "Oil filter", qty: 2, unitPriceFils: 3500, discountPct: 0, partId: filter.id }, labour("AC re-gas", 20000)],
  });
  const link = async () => (await call(app, "POST", `/api/documents/${est.id}/signing-link`, accountant, {})).body;
  const view = (token: string) => call(app, "GET", `/api/public/sign/${token}`);
  const sign = (token: string, body: Record<string, unknown> = {}) =>
    call(app, "POST", `/api/public/sign/${token}`, undefined, { name: "Ahmed Ali", signature: SIGNATURE, declined: [], agree: true, ...body });
  const doc = async (id: string, token = owner) => (await call(app, "GET", `/api/documents/${id}`, token)).body.document;
  return { app, owner, accountant, advisor, customer, filter, jc, est, link, view, sign, doc, stock: () => onHand(app, owner, filter.id), advance: (ms: number) => { t += ms; } };
}

describe("the client's signing link", () => {
  it("is made for a draft estimate (which becomes Sent); the client sees the estimate without costs, signs, and the job card follows", async () => {
    const { link, view, sign, doc, est, jc, stock, app, owner } = await world();
    const made = await link();
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.document).toMatchObject({ status: "sent", signingLink: { state: "open", createdBy: "accountant user", signedAt: null } });
    const page = (await view(made.token)).body;
    expect(page.state).toBe("open");
    expect(page.garage.name).toBeTruthy();
    expect(page.estimate).toMatchObject({ number: est.number, customerName: "Ahmed", totals: { grossFils: 44100 } });
    expect(page.estimate.lines.map((l: any) => l.description)).toEqual(["Brake pads fitting", "Oil filter", "AC re-gas"]);
    const raw = JSON.stringify(page);
    for (const secret of ["cost", "Cost", "margin", "phone\":\"+971 50 111", "partId", "vendor"]) expect(raw).not.toContain(secret);
    expect(await stock()).toBe(5);

    const signed = await sign(made.token, { declined: [2] });
    expect(signed.status).toBe(200);
    expect(signed.body).toMatchObject({ state: "signed", signed: { name: "Ahmed Ali" } });
    const e = await doc(est.id);
    expect(e).toMatchObject({ status: "approved", approval: { via: "link", byName: "Ahmed Ali", recordedBy: null, signature: SIGNATURE }, signingLink: { state: "signed", signedName: "Ahmed Ali" } });
    expect(e.lines.map((l: any) => l.declined)).toEqual([false, false, true]);
    const job = await doc(jc.id);
    expect(job.status).toBe("approved");
    expect(job.lines.map((l: any) => l.description)).toEqual(["Brake pads fitting", "Oil filter"]);
    expect(await stock()).toBe(3);
    // Opening it again shows it signed; signing again is refused.
    expect((await view(made.token)).body.state).toBe("signed");
    expect((await sign(made.token)).body.error).toBe("This estimate is already approved. Thank you.");
    // Kept in the activity log, by no user.
    const log = (await call(app, "GET", "/api/audit", owner)).body;
    const entry = ((log.entries ?? log.items ?? log) as { action: string; userId?: string | null; userName?: string | null }[]).find((x) => x.action === "estimate.signed");
    expect(entry).toBeTruthy();
  });

  it("only the hash of the token is kept", async () => {
    const { link, app } = await world();
    const { token } = await link();
    const row = app.db.get<{ token_hash: string }>("SELECT token_hash FROM estimate_links")!;
    expect(row.token_hash).not.toContain(token);
    expect(JSON.stringify(app.db.all("SELECT * FROM estimate_links"))).not.toContain(token);
  });

  it("stops working when a newer link is made, when voided, when the estimate changes, and after 14 days", async () => {
    const { link, view, sign, app, accountant, est, advance } = await world();
    const first = (await link()).token;
    const second = (await link()).token;
    expect((await view(first)).body).toMatchObject({ state: "voided" });
    expect((await view(first)).body.estimate).toBeUndefined();
    expect((await sign(first)).body.error).toBe("This estimate has changed. Ask the garage for a new link.");
    await call(app, "POST", `/api/documents/${est.id}/signing-link/void`, accountant, {});
    expect((await view(second)).body.state).toBe("voided");

    const third = (await link()).token;
    advance(14 * 86_400_000 + 1);
    expect((await view(third)).body.state).toBe("expired");
    expect((await sign(third)).body.error).toBe("This link has expired. Ask the garage for a new one.");

    const fourth = (await link()).token;
    await call(app, "POST", `/api/documents/${est.id}/approve`, accountant, { via: "phone", byName: "Ahmed", declined: [] });
    expect((await view(fourth)).body.state).toBe("changed");
    await call(app, "POST", `/api/documents/${est.id}/revise`, accountant, {});
    expect((await view(fourth)).body.state).toBe("changed");
  });

  it("refuses a bad token, a missing signature, no tick, and every line declined", async () => {
    const { link, view, sign } = await world();
    expect((await view("not-a-real-token-at-all-xx")).status).toBe(404);
    expect((await view("../../etc")).status).toBe(404);
    const { token } = await link();
    expect((await sign(token, { signature: "data:image/png;base64," })).status).toBe(400);
    expect((await sign(token, { signature: "javascript:alert(1)" })).status).toBe(400);
    expect((await sign(token, { signature: `data:image/png;base64,${"A".repeat(200_001)}` })).status).toBe(400);
    expect((await sign(token, { agree: false })).body.error).toBe("Tick to approve the work");
    expect((await sign(token, { name: "" })).status).toBe(400);
    expect((await sign(token, { declined: [0, 1, 2] })).body.error).toBe("Tick the work you approve");
    expect((await sign(token, { declined: [7] })).status).toBe(400);
    expect((await view(token)).body.state).toBe("open");
  });

  it("only draft or sent estimates get a link, from users who edit documents", async () => {
    const { app, est, accountant, customer } = await world();
    const inv = (await call(app, "POST", "/api/documents", accountant, { type: "invoice", customerId: customer.id, lines: [labour("x", 100)] })).body.document;
    expect((await call(app, "POST", `/api/documents/${inv.id}/signing-link`, accountant, {})).status).toBe(400);
    await call(app, "POST", `/api/documents/${est.id}/approve`, accountant, { via: "phone", byName: "Ahmed", declined: [] });
    expect((await call(app, "POST", `/api/documents/${est.id}/signing-link`, accountant, {})).body.error).toBe(`${est.number} is already approved`);
    expect((await call(app, "POST", `/api/documents/${est.id}/signing-link`, undefined, {})).status).toBe(401);
  });

  it("a link signed before a re-estimate still shows what was signed", async () => {
    const { link, sign, view, app, accountant, est } = await world();
    const { token } = await link();
    await sign(token, { declined: [2] });
    await call(app, "POST", `/api/documents/${est.id}/revise`, accountant, {});
    await call(app, "PUT", `/api/documents/${est.id}/lines`, accountant, { lines: [labour("Brake pads fitting", 15000), labour("Wheel alignment", 9000)] });
    const page = (await view(token)).body;
    expect(page.state).toBe("signed");
    expect(page.estimate.number).toBe(est.number);
    expect(page.estimate.lines.map((l: any) => [l.description, l.declined])).toEqual([["Brake pads fitting", false], ["Oil filter", false], ["AC re-gas", true]]);
  });
});
