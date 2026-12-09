import { describe, expect, it } from "vitest";
import { addUser, call, makeApp, setUp } from "./helpers";

const line = (description: string, discountPct: number) => ({ kind: "labour", description, qty: 1, unitPriceFils: 10000, discountPct });
const setMax = (app: Awaited<ReturnType<typeof makeApp>>, role: string, pct: number) =>
  app.db.run("UPDATE roles SET max_discount_pct = ? WHERE id = ?", [pct, role]);
const OWNER_OK = { username: "owner", password: "owner-pass-1" };

async function garage() {
  const app = await makeApp();
  const owner = await setUp(app);
  const advisor = await addUser(app, owner, "advisor");
  setMax(app, "advisor", 5);
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
  const audits = async () => (await call(app, "GET", "/api/audit?action=discount.approve", owner)).body.entries;
  return { app, owner, advisor, customer, audits };
}

describe("discount limits", () => {
  it("advisors stay within their limit", async () => {
    const { app, advisor, customer, audits } = await garage();
    const body = { type: "estimate", customerId: customer.id, lines: [line("Service", 15)] };
    const refused = await call(app, "POST", "/api/documents", advisor, body);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: "discount_approval", error: "A discount over 5% needs approval from someone allowed to give 15%" });
    const ok = await call(app, "POST", "/api/documents", advisor, { ...body, approval: OWNER_OK });
    expect(ok.status).toBe(200);
    const [entry] = await audits();
    expect(entry.after).toMatchObject({ document: ok.body.document.number, approvedBy: "Owner One", lines: [{ description: "Service", discountPct: 15 }] });
  });

  it("a wrong owner password doesn't approve", async () => {
    const { app, owner, advisor, customer } = await garage();
    await addUser(app, owner, "accountant");
    setMax(app, "accountant", 8);
    const body = { type: "estimate", customerId: customer.id, lines: [line("Service", 15)] };
    expect((await call(app, "POST", "/api/documents", advisor, { ...body, approval: { username: "owner", password: "nope" } })).body.code).toBe("discount_approval");
    // Right password, but their own maximum (8%) doesn't cover 15%.
    const notAllowed = await call(app, "POST", "/api/documents", advisor, { ...body, approval: { username: "accountant", password: "accountant-pass-1" } });
    expect(notAllowed.status).toBe(403);
    expect(notAllowed.body).toMatchObject({ code: "not_allowed_approval", error: "accountant user isn't allowed to approve this" });
    // A wrong password stays the plain refusal.
    expect((await call(app, "POST", "/api/documents", advisor, { ...body, approval: { username: "accountant", password: "nope" } })).body)
      .toMatchObject({ code: "discount_approval" });
  });

  it("a user whose own maximum covers it can approve, and is the one logged", async () => {
    const { app, owner, advisor, customer, audits } = await garage();
    await addUser(app, owner, "accountant");
    setMax(app, "accountant", 15);
    const body = { type: "estimate", customerId: customer.id, lines: [line("Service", 10)] };
    const ok = await call(app, "POST", "/api/documents", advisor, { ...body, approval: { username: "accountant", password: "accountant-pass-1" } });
    expect(ok.status).toBe(200);
    const [entry] = await audits();
    expect(entry.after).toMatchObject({ approvedBy: "accountant user" });
  });

  it("a user whose role is missing never approves", async () => {
    const { app, owner, advisor, customer } = await garage();
    await addUser(app, owner, "accountant");
    app.db.run("UPDATE users SET role = 'gone' WHERE username = 'accountant'");
    const res = await call(app, "POST", "/api/documents", advisor, { type: "estimate", customerId: customer.id, lines: [line("Service", 10)], approval: { username: "accountant", password: "accountant-pass-1" } });
    expect(res.body.code).toBe("not_allowed_approval");
  });

  it("an approved discount isn't asked again", async () => {
    const { app, advisor, customer } = await garage();
    const doc = (await call(app, "POST", "/api/documents", advisor, { type: "estimate", customerId: customer.id, lines: [line("Service", 15), line("Wash", 0)], approval: OWNER_OK })).body.document;
    const res = await call(app, "PUT", `/api/documents/${doc.id}/lines`, advisor, { lines: [line("Service", 15), line("Wash and vacuum", 0)] });
    expect(res.status).toBe(200);
    const more = await call(app, "PUT", `/api/documents/${doc.id}/lines`, advisor, { lines: [line("Service", 20), line("Wash and vacuum", 0)] });
    expect(more.body.code).toBe("discount_approval");
  });

  it("the owner needs no approval", async () => {
    const { app, owner, customer, audits } = await garage();
    expect((await call(app, "POST", "/api/documents", owner, { type: "estimate", customerId: customer.id, lines: [line("Service", 50)] })).status).toBe(200);
    expect(await audits()).toHaveLength(0);
  });

  it("an approval covers that line only, not a different line put in its place", async () => {
    const { app, advisor, customer } = await garage();
    const wiper = { kind: "part", description: "Wiper blade", qty: 1, unitPriceFils: 2000, discountPct: 50 };
    const doc = (await call(app, "POST", "/api/documents", advisor, { type: "estimate", customerId: customer.id, lines: [wiper], approval: OWNER_OK })).body.document;
    const overhaul = { kind: "labour", description: "Engine overhaul", qty: 1, unitPriceFils: 800000, discountPct: 50 };
    expect((await call(app, "PUT", `/api/documents/${doc.id}/lines`, advisor, { lines: [overhaul] })).body.code).toBe("discount_approval");
    expect((await call(app, "PUT", `/api/documents/${doc.id}/lines`, advisor, { lines: [{ ...wiper, qty: 10 }] })).body.code).toBe("discount_approval");
    expect((await call(app, "PUT", `/api/documents/${doc.id}/lines`, advisor, { lines: [{ ...wiper, discountPct: 40 }] })).status).toBe(200);
  });

  it("a role with the credit-override right approves going over the credit limit", async () => {
    const { app, owner } = await garage();
    const asker = await addUser(app, owner, "accountant");
    const perms = { areas: { invoices: "edit", customers: "view" }, rights: ["credit.override"] };
    const now = new Date().toISOString();
    app.db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('lead', 'Lead', ?, 0, NULL, ?, ?)", [JSON.stringify(perms), now, now]);
    expect((await call(app, "POST", "/api/users", owner, { name: "Lena Lead", username: "lead", role: "lead", password: "lead-pass-1" })).status).toBe(200);
    await call(app, "PUT", "/api/settings/credit", owner, { overLimit: "approve" });
    const c = (await call(app, "POST", "/api/customers", owner, { name: "Fleet LLC", kind: "company", creditAllowed: true, creditLimitFils: 1000 })).body.customer;
    const draft = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: c.id, lines: [line("Service", 0)] })).body.document;
    const asked = await call(app, "POST", `/api/documents/${draft.id}/issue`, asker, {});
    expect(asked.body).toMatchObject({ code: "credit_approval" });
    expect(asked.body.error).toMatch(/\. Someone allowed to approve it needs to\.$/);
    const ok = await call(app, "POST", `/api/documents/${draft.id}/issue`, asker, { approval: { username: "lead", password: "lead-pass-1" } });
    expect(ok.status).toBe(200);
    const log = (await call(app, "GET", "/api/audit?action=credit.override", owner)).body.entries;
    expect(log[0].after).toMatchObject({ approvedBy: "Lena Lead" });
  });
});

