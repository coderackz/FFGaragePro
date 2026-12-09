import { describe, expect, it } from "vitest";
import { addUser, call, makeApp, setUp } from "./helpers";

const parts = (level: "view" | "edit") => ({ areas: { inventory: level }, rights: [] as string[] });
const input = (name: string, extra: object = {}) => ({ name, permissions: parts("view"), maxDiscountPct: 0, ...extra });

describe("roles API", () => {
  it("creates, lists, edits and deletes a role", async () => {
    const app = await makeApp();
    const owner = await setUp(app);

    // Rights are normalised: ticking a right lifts its area; the name is stored trimmed.
    const made = await call(app, "POST", "/api/roles", owner, { name: "  Parts clerk  ", permissions: { areas: {}, rights: ["costs.view"] }, maxDiscountPct: 5 });
    expect(made.status).toBe(200);
    const role = made.body.role;
    expect(role).toMatchObject({ name: "Parts clerk", maxDiscountPct: 5, builtIn: null, owner: false, userCount: 0 });
    expect(role.permissions.rights).toEqual(["costs.view"]);
    expect(Object.keys(role.permissions.areas).length).toBeGreaterThan(0);

    const list = (await call(app, "GET", "/api/roles", owner)).body.roles as { id: string; name: string; owner: boolean }[];
    expect(list[0]).toMatchObject({ id: "owner", owner: true });
    expect(list.find((r) => r.id === role.id)).toBeTruthy();
    const rest = list.slice(1).map((r) => r.name);
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)));

    const edited = await call(app, "PATCH", `/api/roles/${role.id}`, owner, { name: "Stores", maxDiscountPct: 10 });
    expect(edited.status).toBe(200);
    expect(edited.body.role).toMatchObject({ name: "Stores", maxDiscountPct: 10 });
    expect(edited.body.role.permissions.rights).toEqual(["costs.view"]);

    expect((await call(app, "DELETE", `/api/roles/${role.id}`, owner)).status).toBe(200);
    expect((await call(app, "GET", "/api/roles", owner)).body.roles.some((r: { id: string }) => r.id === role.id)).toBe(false);
    expect((await call(app, "PATCH", `/api/roles/${role.id}`, owner, { name: "X" })).status).toBe(404);
    expect((await call(app, "DELETE", `/api/roles/${role.id}`, owner)).status).toBe(404);
  });

  it("lists roles even when one has unreadable permissions", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const t = new Date().toISOString();
    app.db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('bad', 'Broken', 'not json', 0, NULL, ?, ?)", [t, t]);
    const res = await call(app, "GET", "/api/roles", owner);
    expect(res.status).toBe(200);
    expect(res.body.roles.find((r: { id: string }) => r.id === "bad").permissions).toEqual({ areas: {}, rights: [] });
  });

  it("won't change or delete the Owner role", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const patch = await call(app, "PATCH", "/api/roles/owner", owner, { name: "Boss" });
    expect(patch.status).toBe(409);
    expect(patch.body.error ?? patch.body.message).toContain("The Owner role can't be changed");
    expect((await call(app, "DELETE", "/api/roles/owner", owner)).status).toBe(409);
  });

  it("won't delete a role anyone holds, active or not", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const role = (await call(app, "POST", "/api/roles", owner, input("Clerk"))).body.role;
    await addUser(app, owner, role.id, "clerk1");
    await addUser(app, owner, role.id, "clerk2");
    const users = (await call(app, "GET", "/api/users", owner)).body.users as { id: string; username: string }[];
    await call(app, "PATCH", `/api/users/${users.find((u) => u.username === "clerk2")!.id}`, owner, { active: false });

    expect((await call(app, "GET", "/api/roles", owner)).body.roles.find((r: { id: string }) => r.id === role.id).userCount).toBe(2);
    const del = await call(app, "DELETE", `/api/roles/${role.id}`, owner);
    expect(del.status).toBe(409);
    expect(JSON.stringify(del.body)).toContain("role_in_use");
    expect(JSON.stringify(del.body)).toContain("2 users have this role — give them another role first");
  });

  it("refuses duplicate (trimmed, any case) and empty names", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const a = (await call(app, "POST", "/api/roles", owner, input("Clerk"))).body.role;
    const dup = await call(app, "POST", "/api/roles", owner, input("  cLERK "));
    expect(dup.status).toBe(409);
    expect(JSON.stringify(dup.body)).toContain("A role with that name already exists");
    // A built-in's name counts too.
    expect((await call(app, "POST", "/api/roles", owner, input("cashier"))).status).toBe(409);
    expect((await call(app, "POST", "/api/roles", owner, input("Cashier"))).status).toBe(409);
    const b = (await call(app, "POST", "/api/roles", owner, input("Other"))).body.role;
    expect((await call(app, "PATCH", `/api/roles/${b.id}`, owner, { name: "CLERK" })).status).toBe(409);
    // Keeping (or re-casing) its own name is fine.
    expect((await call(app, "PATCH", `/api/roles/${a.id}`, owner, { name: "CLERK" })).status).toBe(200);

    expect((await call(app, "POST", "/api/roles", owner, input(""))).status).toBe(400);
    expect((await call(app, "POST", "/api/roles", owner, input("   "))).status).toBe(400);
    expect((await call(app, "PATCH", `/api/roles/${b.id}`, owner, { name: "  " })).status).toBe(400);
  });

  it("is the Owner's alone: an accountant gets 403 on every roles route", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const acc = await addUser(app, owner, "accountant", "acc");
    const role = (await call(app, "POST", "/api/roles", owner, input("Clerk"))).body.role;
    expect((await call(app, "GET", "/api/roles", acc)).status).toBe(403);
    expect((await call(app, "POST", "/api/roles", acc, input("Mine"))).status).toBe(403);
    expect((await call(app, "PATCH", `/api/roles/${role.id}`, acc, { name: "Mine" })).status).toBe(403);
    expect((await call(app, "DELETE", `/api/roles/${role.id}`, acc)).status).toBe(403);
  });

  it("writes an audit row for each change", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const role = (await call(app, "POST", "/api/roles", owner, input("Clerk"))).body.role;
    await call(app, "PATCH", `/api/roles/${role.id}`, owner, { maxDiscountPct: 7 });
    await call(app, "DELETE", `/api/roles/${role.id}`, owner);
    const rows = app.db.all<{ action: string; entity_id: string }>("SELECT action, entity_id FROM audit_log WHERE action LIKE 'role.%' ORDER BY rowid");
    expect(rows.map((r) => r.action)).toEqual(["role.create", "role.update", "role.delete"]);
    expect(rows.every((r) => r.entity_id === role.id)).toBe(true);
  });

  it("a user given the new role can do what it allows on their next request", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const role = (await call(app, "POST", "/api/roles", owner, input("Parts reader"))).body.role;
    const token = await addUser(app, owner, role.id, "reader");
    expect((await call(app, "GET", "/api/parts", token)).status).toBe(200);
    expect((await call(app, "GET", "/api/customers", token)).status).toBe(403);
    await call(app, "PATCH", `/api/roles/${role.id}`, owner, { permissions: { areas: { customers: "view" }, rights: [] } });
    expect((await call(app, "GET", "/api/customers", token)).status).toBe(200);
    expect((await call(app, "GET", "/api/parts", token)).status).toBe(403);
  });
});
