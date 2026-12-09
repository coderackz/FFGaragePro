import { afterEach, describe, expect, it } from "vitest";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { call, garageApp, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const PERMS = { areas: { jobs: "edit" }, rights: [] };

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
  /** One PC pushes its changes to the cloud, then pulls everything else. */
  const sync = (pc: App, code: string) => {
    const entries = localChanges(pc.db, Number(getState(pc.db, "last_pushed_seq") ?? 0));
    const pushed = applyAtCloud(C.db, code, entries);
    if (entries.length) setState(pc.db, "last_pushed_seq", String(entries.at(-1)!.seq));
    const pulled = applyAtPc(pc.db, changesFor(C.db, Number(getState(pc.db, "last_pulled_seq") ?? 0), code));
    return { pushed, pulled };
  };
  return { A, B, C, token, syncA: () => sync(A, "P1"), syncB: () => sync(B, "P2") };
}

const roleIssues = (app: App) => app.db.all<{ id: string; table_name: string; row_id: string; message: string }>(
  "SELECT id, table_name, row_id, message FROM sync_issues WHERE kind = 'role_missing'",
);

describe("roles across computers", () => {
  for (const deleterFirst of [false, true]) it(`a role deleted on one PC while another gives it to a user: the user has no access and one sync issue says so (${deleterFirst ? "deleting PC" : "assigning PC"} syncs first)`, async () => {
    let roleId = "";
    let userId = "";
    const { A, B, C, token, syncA, syncB } = await garage(async (app, t) => {
      roleId = (await call(app, "POST", "/api/roles", t, { name: "Body shop", permissions: PERMS, maxDiscountPct: 0 })).body.role.id;
      userId = (await call(app, "POST", "/api/users", t, { name: "Ravi", username: "ravi", role: "cashier", password: "ravi-pass-1" })).body.user.id;
    });
    // Offline: PC A deletes the role (nobody holds it there); PC B gives it to Ravi.
    expect((await call(A, "DELETE", `/api/roles/${roleId}`, token)).status).toBe(200);
    expect((await call(B, "PATCH", `/api/users/${userId}`, token, { role: roleId })).status).toBe(200);
    const [first, second] = deleterFirst ? [syncA, syncB] : [syncB, syncA];
    first();
    second();
    first();
    second();

    for (const app of [A, B, C]) {
      expect(app.db.get("SELECT role FROM users WHERE id = ?", [userId])).toEqual({ role: roleId });
      expect(app.db.get("SELECT 1 FROM roles WHERE id = ?", [roleId])).toBeUndefined();
    }
    const atCloud = roleIssues(C);
    expect(atCloud).toEqual([{
      id: expect.any(String), table_name: "users", row_id: userId,
      message: "Ravi has no role (it was deleted on another PC). They can't use the app until the Owner gives them a role.",
    }]);
    // The same issue (same id) on both PCs, once each; syncing again doesn't add another.
    expect(roleIssues(A)).toEqual(atCloud);
    expect(roleIssues(B)).toEqual(atCloud);
    syncA();
    syncB();
    for (const app of [A, B, C]) expect(roleIssues(app)).toHaveLength(1);
    // The Owner keeps access and isn't flagged; Ravi signs in but has no permissions.
    const login = await call(B, "POST", "/api/auth/login", undefined, { username: "ravi", password: "ravi-pass-1" });
    expect(login.status).toBe(200);
    const me = await call(B, "GET", "/api/me", login.body.token);
    expect(me.status).toBe(200);
    expect(me.body.user.permissions).toEqual([]);
    expect((await call(B, "GET", "/api/me", token)).body.user.permissions.length).toBeGreaterThan(0);
  }, 90_000);

  for (const deleterFirst of [false, true]) it(`a built-in role deleted on one PC isn't brought back by an edit made on another (${deleterFirst ? "deleting PC" : "editing PC"} syncs first)`, async () => {
    const { A, B, C, token, syncA, syncB } = await garage();
    expect((await call(A, "DELETE", "/api/roles/cashier", token)).status).toBe(200);
    expect((await call(B, "PATCH", "/api/roles/cashier", token, { name: "Till" })).status).toBe(200);
    const [first, second] = deleterFirst ? [syncA, syncB] : [syncB, syncA];
    first();
    second();
    first();
    second();
    for (const app of [A, B, C]) expect(app.db.get("SELECT 1 FROM roles WHERE id = 'cashier'")).toBeUndefined();
  }, 90_000);

  it("the same role name made on two PCs offline (case and spaces aside) → the later one is renamed, one sync issue, nothing fails", async () => {
    const { A, B, C, token, syncA, syncB } = await garage();
    const painter = (await call(A, "POST", "/api/roles", token, { name: "Painter", permissions: PERMS, maxDiscountPct: 0 })).body.role;
    // A name that differs only by case and a leading space (as an older PC or a hand edit might store it).
    const at = new Date().toISOString();
    B.db.run("INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('r-b', ' painter', ?, 0, NULL, ?, ?)", [
      JSON.stringify(PERMS), at, at,
    ]);
    syncA();
    const { pushed } = syncB();
    syncA();
    syncB();

    expect(pushed.issues).toEqual([expect.objectContaining({
      kind: "unique_rename", table: "roles", rowId: "r-b",
      message: `Role name "painter" was added in two places. The one from P2 is now "painter (2)".`,
    })]);
    const names = (app: App) => app.db.all<{ id: string; name: string }>("SELECT id, name FROM roles WHERE built_in IS NULL ORDER BY name");
    expect(names(C)).toEqual([{ id: painter.id, name: "Painter" }, { id: "r-b", name: "painter (2)" }]);
    expect(names(A)).toEqual(names(C));
    expect(names(B)).toEqual(names(C));
    for (const app of [A, B, C]) expect(app.db.all("SELECT 1 FROM sync_issues WHERE kind = 'apply_failed'")).toEqual([]);
  }, 90_000);
});
