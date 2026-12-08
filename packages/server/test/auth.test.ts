import { describe, expect, it } from "vitest";
import { addUser, call, makeApp, SETUP, setUp } from "./helpers";

describe("setup and auth", () => {
  it("sets up once", async () => {
    const app = await makeApp();
    expect((await call(app, "GET", "/api/setup/status")).body.configured).toBe(false);
    await setUp(app);
    expect((await call(app, "GET", "/api/setup/status")).body.configured).toBe(true);
    expect((await call(app, "POST", "/api/setup", undefined, SETUP)).status).toBe(409);
  });

  it("rejects bad setup input with a readable message", async () => {
    const app = await makeApp();
    const res = await call(app, "POST", "/api/setup", undefined, { ...SETUP, owner: { ...SETUP.owner, password: "short" } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/8 characters/);
  });

  it("logs in and rejects a wrong password", async () => {
    const app = await makeApp();
    await setUp(app);
    expect((await call(app, "POST", "/api/auth/login", undefined, { username: "owner", password: "nope" })).status).toBe(401);
    const ok = await call(app, "POST", "/api/auth/login", undefined, { username: "OWNER", password: "owner-pass-1" });
    expect(ok.status).toBe(200);
    expect((await call(app, "GET", "/api/me", ok.body.token)).body.user.role).toBe("owner");
  });

  it("requires a session", async () => {
    const app = await makeApp();
    await setUp(app);
    expect((await call(app, "GET", "/api/me")).status).toBe(401);
    expect((await call(app, "GET", "/api/me", "made-up")).status).toBe(401);
  });

  it("logout ends the session", async () => {
    const app = await makeApp();
    const token = await setUp(app);
    await call(app, "POST", "/api/auth/logout", token);
    expect((await call(app, "GET", "/api/me", token)).status).toBe(401);
  });
});

describe("users and roles", () => {
  it("only the owner manages users and settings", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    const accountant = await addUser(app, owner, "accountant");
    expect((await call(app, "GET", "/api/users", advisor)).status).toBe(403);
    expect((await call(app, "GET", "/api/users", accountant)).status).toBe(403);
    expect((await call(app, "GET", "/api/users", owner)).body.users).toHaveLength(3);
    expect((await call(app, "PATCH", "/api/settings", advisor, SETUP.garage)).status).toBe(403);
    expect((await call(app, "GET", "/api/settings", advisor)).body.garage.trn).toBe(SETUP.garage.trn);
  });

  it("deactivated users are signed out and cannot log in", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    const list = (await call(app, "GET", "/api/users", owner)).body.users;
    const id = list.find((u: any) => u.role === "advisor").id;
    await call(app, "PATCH", `/api/users/${id}`, owner, { active: false });
    expect((await call(app, "GET", "/api/me", advisor)).status).toBe(401);
    expect((await call(app, "POST", "/api/auth/login", undefined, { username: "advisor", password: "advisor-pass-1" })).status).toBe(401);
  });

  it("keeps at least one active owner", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const me = (await call(app, "GET", "/api/me", owner)).body.user;
    const res = await call(app, "PATCH", `/api/users/${me.id}`, owner, { role: "advisor" });
    expect(res.status).toBe(400);
  });

  it("duplicate usernames are rejected", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const res = await call(app, "POST", "/api/users", owner, { name: "X", username: "Owner", role: "advisor", password: "12345678" });
    expect(res.status).toBe(409);
  });
});

describe("the signed-in user's permissions come from their role", () => {
  it("lists the owner's permissions and role name", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const me = (await call(app, "GET", "/api/me", owner)).body.user;
    expect(me).toMatchObject({ role: "owner", roleName: "Owner", owner: true, maxDiscountPct: 100 });
    expect(me.permissions).toEqual(expect.arrayContaining(["users.manage", "audit.view", "integrations.manage", "jobs.edit"]));
  });

  it("an Owner is everything even when the owner role row is missing", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    app.db.run("DELETE FROM roles WHERE id = 'owner'");
    const me = (await call(app, "GET", "/api/me", owner)).body.user;
    expect(me).toMatchObject({ owner: true, maxDiscountPct: 100 });
    expect(me.permissions).toContain("users.manage");
    expect((await call(app, "GET", "/api/users", owner)).status).toBe(200);
  });

  it("a role change applies on the same session's next request", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    const before = (await call(app, "GET", "/api/me", advisor)).body.user;
    expect(before).toMatchObject({ role: "advisor", roleName: "Service Advisor", owner: false });
    expect(before.permissions).toContain("jobs.edit");
    expect(before.permissions).not.toContain("payments.record");
    expect((await call(app, "PATCH", `/api/users/${before.id}`, owner, { role: "cashier" })).status).toBe(200);
    const after = (await call(app, "GET", "/api/me", advisor)).body.user;
    expect(after).toMatchObject({ role: "cashier", roleName: "Cashier", maxDiscountPct: 0 });
    expect(after.permissions).toContain("payments.record");
    expect(after.permissions).not.toContain("jobs.edit");
  });

  it("the role's max discount comes from the roles table", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    app.db.run("UPDATE roles SET max_discount_pct = 7.5 WHERE id = 'advisor'");
    expect((await call(app, "GET", "/api/me", advisor)).body.user.maxDiscountPct).toBe(7.5);
  });

  it("a user whose role was deleted gets no access, without a crash", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    expect((await call(app, "POST", "/api/customers", advisor, { name: "Before" })).status).toBe(200);
    app.db.run("DELETE FROM roles WHERE id = 'advisor'");
    const me = await call(app, "GET", "/api/me", advisor);
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ role: "advisor", roleName: null, owner: false, permissions: [], maxDiscountPct: 0 });
    expect((await call(app, "GET", "/api/customers", advisor)).status).toBe(403);
    expect((await call(app, "POST", "/api/customers", advisor, { name: "After" })).status).toBe(403);
  });

  it("a role whose stored permissions can't be read counts as missing", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    app.db.run("UPDATE roles SET permissions = 'not json{' WHERE id = 'advisor'");
    const me = await call(app, "GET", "/api/me", advisor);
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ roleName: null, permissions: [], maxDiscountPct: 0 });
    expect((await call(app, "POST", "/api/customers", advisor, { name: "X" })).status).toBe(403);
  });

  it("a role whose stored permissions have the wrong shape counts as missing, and nothing crashes", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    for (const bad of [
      { areas: { customers: "edit" }, rights: 5 },
      { areas: { customers: "edit" }, rights: { 0: "invoices.issue" } },
      { areas: { customers: "edit" }, rights: "invoices.issue messages.send" },
      { areas: { customers: "edit" }, rights: true },
      { areas: "customers", rights: [] },
      { areas: ["edit"], rights: [] },
      [],
      42,
      null,
    ]) {
      app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify(bad)]);
      const me = await call(app, "GET", "/api/me", advisor);
      expect(me.status, JSON.stringify(bad)).toBe(200);
      expect(me.body.user, JSON.stringify(bad)).toMatchObject({ roleName: null, permissions: [], maxDiscountPct: 0 });
      expect((await call(app, "POST", "/api/customers", advisor, { name: "X" })).status, JSON.stringify(bad)).toBe(403);
    }
    // Missing pieces are fine: no rights is no rights.
    app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "edit" } })]);
    const me = (await call(app, "GET", "/api/me", advisor)).body.user;
    expect(me.roleName).toBe("Service Advisor");
    expect([...me.permissions].sort()).toEqual(["customers.edit", "customers.view"]);
  });

  it("document changes are checked against the document's own area", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const t = new Date().toISOString();
    app.db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('jobs_only', 'Jobs only', ?, 0, NULL, ?, ?)", [
      JSON.stringify({ areas: { customers: "edit", jobs: "edit" }, rights: [] }), t, t,
    ]);
    const jobs = await addUser(app, owner, "jobs_only", "jobsonly");
    const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
    const line = { kind: "labour", description: "Service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
    const invoice = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [line] })).body.document;
    const job = await call(app, "POST", "/api/documents", jobs, { type: "jobcard", customerId: customer.id, lines: [line] });
    expect(job.status).toBe(200);
    expect((await call(app, "POST", "/api/documents", jobs, { type: "invoice", customerId: customer.id, lines: [line] })).status).toBe(403);
    expect((await call(app, "PUT", `/api/documents/${job.body.document.id}/lines`, jobs, { lines: [line, line] })).status).toBe(200);
    expect((await call(app, "PUT", `/api/documents/${invoice.id}/lines`, jobs, { lines: [line, line] })).status).toBe(403);
    expect((await call(app, "PATCH", `/api/documents/${invoice.id}`, jobs, { notes: "x" })).status).toBe(403);
    expect((await call(app, "PUT", `/api/documents/${invoice.id}/discount`, jobs, { kind: "percent", value: 1 })).status).toBe(403);
    // Turning a job card into an invoice makes an invoice: Invoices Edit.
    expect((await call(app, "POST", `/api/documents/${job.body.document.id}/convert`, jobs, {})).status).toBe(403);
    expect((await call(app, "POST", `/api/documents/${job.body.document.id}/convert`, owner, {})).status).toBe(200);
  });

  it("a user can only be given a role that exists", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const created = await call(app, "POST", "/api/users", owner, { name: "X", username: "xuser", role: "nope", password: "12345678" });
    expect(created.status).toBe(400);
    expect(created.body.error).toBe("That role doesn't exist");
    expect((await call(app, "POST", "/api/users", owner, { name: "C", username: "cash", role: "cashier", password: "12345678" })).status).toBe(200);
    const id = (await call(app, "GET", "/api/users", owner)).body.users.find((u: any) => u.username === "cash").id;
    const changed = await call(app, "PATCH", `/api/users/${id}`, owner, { role: "gone" });
    expect(changed.status).toBe(400);
    expect(changed.body.error).toBe("That role doesn't exist");
  });
});

describe("cross-origin access", () => {
  it("allows the screens to PATCH and PUT from another origin", async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/documents/x",
      headers: { origin: "http://localhost:5180", "access-control-request-method": "PATCH" },
    });
    expect(res.headers["access-control-allow-methods"]).toContain("PATCH");
    expect(res.headers["access-control-allow-methods"]).toContain("PUT");
  });
});
