import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "@ffgp/server";
import { installCapture, localChanges } from "../src/index";
import { tempDir } from "./helpers";

const T = "2026-11-01T08:00:00.000Z";

describe("migration 32 on a linked PC", () => {
  it("turns its own Open job cards Approved without sending that as a change (the cloud may have moved them on)", () => {
    const file = join(tempDir(), "garage.db");
    const old = new Db(file, { migrateTo: 31 });
    installCapture(old, "local");
    old.run("INSERT INTO customers (id, kind, name, created_at, updated_at) VALUES ('c1', 'individual', 'Ahmed', ?, ?)", [T, T]);
    old.run("INSERT INTO documents (id, type, seq, number, status, customer_id, created_at, updated_at) VALUES ('j1', 'jobcard', 1, 'JC-00001', 'open', 'c1', ?, ?)", [T, T]);
    const before = localChanges(old, 0).length;
    old.close();

    const db = new Db(file);
    expect(db.get("SELECT status FROM documents WHERE id = 'j1'")).toEqual({ status: "approved" });
    expect(localChanges(db, 0).length).toBe(before);
    // Capture is back once the app starts, with the new columns.
    installCapture(db, "local");
    db.run("UPDATE documents SET qc_note = 'x' WHERE id = 'j1'");
    const last = localChanges(db, 0).at(-1)!;
    expect(last).toMatchObject({ table: "documents", rowId: "j1" });
    expect(last.data).toHaveProperty("qc_note", "x");
    db.close();
  });
});
