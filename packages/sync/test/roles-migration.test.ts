import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "@ffgp/server";
import { installCapture, localChanges, SYNC_TABLES } from "../src/index";
import { tempDir } from "./helpers";

const T = "2026-11-01T22:30:00.000Z";

function oldDb(settings: [string, string][]) {
  const file = join(tempDir(), "garage.db");
  const old = new Db(file, { migrateTo: 33 });
  installCapture(old, "local");
  for (const [k, v] of settings) old.run("INSERT INTO settings (key, value) VALUES (?, ?)", [k, v]);
  for (const [id, role] of [["u1", "owner"], ["u2", "accountant"], ["u3", "advisor"]] as [string, string][]) {
    old.run("INSERT INTO users (id, name, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, 'x', ?, ?)", [id, id, id, role, T, T]);
  }
  const before = localChanges(old, 0).length;
  old.close();
  return { file, before };
}

describe("migration 34: roles", () => {
  it("makes the seven starting roles from the stored discount limits, keeps users, and syncs roles from then on", () => {
    const { file, before } = oldDb([["pricing.maxDiscountAccountantPct", "15"], ["pricing.maxDiscountAdvisorPct", "5"]]);
    const db = new Db(file);
    const rows = db.all<{ id: string; max_discount_pct: number; built_in: string | null }>("SELECT id, max_discount_pct, built_in FROM roles ORDER BY id");
    expect(rows).toHaveLength(7);
    const max = Object.fromEntries(rows.map((r) => [r.id, r.max_discount_pct]));
    expect(max).toMatchObject({ owner: 100, accountant: 15, admin: 15, advisor: 5, cashier: 0 });
    expect(JSON.parse(db.get<{ permissions: string }>("SELECT permissions FROM roles WHERE id = 'owner'")!.permissions)).toEqual({ areas: {}, rights: [] });
    expect(db.all("SELECT id, role FROM users ORDER BY id")).toEqual([{ id: "u1", role: "owner" }, { id: "u2", role: "accountant" }, { id: "u3", role: "advisor" }]);
    expect(localChanges(db, 0).length).toBe(before);
    installCapture(db, "local");
    db.run("UPDATE roles SET name = 'Front desk' WHERE id = 'advisor'");
    const last = localChanges(db, 0).at(-1)!;
    expect(last.table).toBe("roles");
    expect(last.data).toHaveProperty("name", "Front desk");
    db.run("INSERT INTO users (id, name, username, role, password_hash, created_at, updated_at) VALUES ('u4', 'Sam', 'sam', 'cashier', 'x', ?, ?)", [T, T]);
    expect(db.get("SELECT role FROM users WHERE id = 'u4'")).toEqual({ role: "cashier" });
    expect(() => db.run("INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('r9', ' ADMIN ', '{}', ?, ?)", [T, T])).toThrow();
    const names = SYNC_TABLES.map((t) => t.name);
    expect(names.indexOf("roles")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("roles")).toBeLessThan(names.indexOf("users"));
    db.close();
  });

  it("starts both discount limits at 100 when none were stored", () => {
    const { file } = oldDb([]);
    const db = new Db(file);
    const max = Object.fromEntries(db.all<{ id: string; max_discount_pct: number }>("SELECT id, max_discount_pct FROM roles").map((r) => [r.id, r.max_discount_pct]));
    expect(max).toMatchObject({ owner: 100, accountant: 100, admin: 100, advisor: 100, cashier: 0 });
    db.close();
  });

  it("migration 35 keeps each sync issue's rowid (the cloud's cursor) and allows role_missing", () => {
    const file = join(tempDir(), "garage.db");
    const old = new Db(file, { migrateTo: 34 });
    for (const [rowid, id] of [[5, "i5"], [9, "i9"], [40, "i40"]] as const) {
      old.run("INSERT INTO sync_issues (rowid, id, at, kind, table_name, row_id, message) VALUES (?, ?, ?, 'apply_failed', 'users', ?, 'x')", [rowid, id, T, id]);
    }
    old.close();
    const db = new Db(file);
    expect(db.all("SELECT rowid AS r, id FROM sync_issues ORDER BY rowid")).toEqual([{ r: 5, id: "i5" }, { r: 9, id: "i9" }, { r: 40, id: "i40" }]);
    db.run("INSERT INTO sync_issues (id, at, kind, table_name, row_id, message) VALUES ('i41', ?, 'role_missing', 'users', 'u1', 'x')", [T]);
    expect(db.get("SELECT rowid AS r FROM sync_issues WHERE id = 'i41'")).toEqual({ r: 41 });
    db.close();
  });
});
