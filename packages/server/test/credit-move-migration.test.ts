import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { SCHEMA_VERSION } from "../src/migrations";
import { tempDir } from "./helpers";

const T = "2026-12-27T08:00:00.000Z";
const rights = (db: Db, id: string) => (JSON.parse(db.get<{ permissions: string }>("SELECT permissions FROM roles WHERE id = ?", [id])!.permissions) as { rights: string[] }).rights;

function garageAt38(prepare?: (db: Db) => void): string {
  const file = join(tempDir(), "garage.db");
  const db = new Db(file, { migrateTo: 38 });
  // A garage set up before the right existed: its starter roles were seeded without it.
  for (const r of db.all<{ id: string; permissions: string }>("SELECT id, permissions FROM roles WHERE built_in IS NOT NULL")) {
    const p = JSON.parse(r.permissions) as { rights: string[] };
    db.run("UPDATE roles SET permissions = ? WHERE id = ?", [JSON.stringify({ ...p, rights: p.rights.filter((x) => x !== "credit.move") }), r.id]);
  }
  db.run(
    "INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('custom', 'Custom', ?, 0, NULL, ?, ?)",
    [JSON.stringify({ areas: { invoices: "edit" }, rights: ["invoices.issue"] }), T, T],
  );
  prepare?.(db);
  db.close();
  return file;
}

describe("migration 39: Move credit between customers", () => {
  it("gives Move credit to the built-in Admin / Accountant and Admin roles only", () => {
    const before = new Db(garageAt38(), { migrateTo: 38 });
    expect(rights(before, "accountant")).not.toContain("credit.move");
    before.close();
    const db = new Db(garageAt38());
    expect(rights(db, "accountant")).toContain("credit.move");
    expect(rights(db, "admin")).toContain("credit.move");
    expect(rights(db, "advisor")).not.toContain("credit.move");
    expect(rights(db, "cashier")).not.toContain("credit.move");
    expect(rights(db, "custom")).toEqual(["invoices.issue"]);
    expect(db.get("SELECT MAX(id) AS v FROM schema_migrations")).toEqual({ v: 40 });
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(39);
    db.close();
  });

  it("doesn't add it twice", () => {
    const db = new Db(garageAt38((d) => {
      const p = JSON.parse(d.get<{ permissions: string }>("SELECT permissions FROM roles WHERE id = 'accountant'")!.permissions) as { rights: string[] };
      d.run("UPDATE roles SET permissions = ? WHERE id = 'accountant'", [JSON.stringify({ ...p, rights: [...p.rights, "credit.move"] })]);
    }));
    expect(rights(db, "accountant").filter((r) => r === "credit.move")).toHaveLength(1);
    db.close();
  });
});
