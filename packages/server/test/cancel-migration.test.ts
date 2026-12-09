import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { tempDir } from "./helpers";

const T = "2026-12-01T08:00:00.000Z";

function garageAt35(): string {
  const file = join(tempDir(), "garage.db");
  const db = new Db(file, { migrateTo: 35 });
  db.run("INSERT INTO customers (id, kind, name, created_at, updated_at) VALUES ('c1', 'company', 'Fleet LLC', ?, ?)", [T, T]);
  db.run("INSERT INTO vehicles (id, customer_id, plate, created_at, updated_at) VALUES ('v1', 'c1', 'A 123', ?, ?)", [T, T]);
  db.run(
    `INSERT INTO documents (id, type, series, seq, number, status, customer_id, net_fils, vat_fils, gross_fils, created_at, updated_at)
     VALUES ('d1', 'invoice', '', 1, 'INV-00001', 'draft', 'c1', 100, 5, 105, ?, ?)`,
    [T, T],
  );
  db.run("INSERT INTO document_lines (id, document_id, position, kind, description, qty, unit_price_fils, net_fils, vat_fils, gross_fils) VALUES ('l1', 'd1', 0, 'part', 'Filter', 1, 100, 100, 5, 105)");
  for (const [rowid, id] of [[5, "i5"], [9, "i9"]] as const) {
    db.run("INSERT INTO sync_issues (rowid, id, at, kind, table_name, row_id, message) VALUES (?, ?, ?, 'apply_failed', 'documents', 'd1', 'x')", [rowid, id, T]);
  }
  db.close();
  return file;
}

const invoice = (db: Db, id: string, seq: number, source: string, cancelledAt: string | null) =>
  db.run(
    `INSERT INTO documents (id, type, series, seq, number, status, customer_id, source_id, cancelled_at, net_fils, vat_fils, gross_fils, created_at, updated_at)
     VALUES (?, 'invoice', '', ?, ?, 'draft', 'c1', ?, ?, 0, 0, 0, ?, ?)`,
    [id, seq, `INV-${seq}`, source, cancelledAt, T, T],
  );

describe("migration 36: cancel and archive", () => {
  it("adds the columns with empty defaults and keeps sync issue rowids", () => {
    const db = new Db(garageAt35());
    expect(db.get("SELECT cancelled_at, cancelled_by, cancel_remark, cancelled_from FROM documents WHERE id = 'd1'")).toEqual({ cancelled_at: null, cancelled_by: null, cancel_remark: null, cancelled_from: null });
    expect(db.get("SELECT cancel_keep FROM document_lines WHERE id = 'l1'")).toEqual({ cancel_keep: 0 });
    expect(db.get("SELECT archived_at FROM customers WHERE id = 'c1'")).toEqual({ archived_at: null });
    expect(db.get("SELECT archived_at FROM vehicles WHERE id = 'v1'")).toEqual({ archived_at: null });
    expect(db.all("SELECT rowid, id FROM sync_issues ORDER BY rowid")).toEqual([{ rowid: 5, id: "i5" }, { rowid: 9, id: "i9" }]);
    db.run("INSERT INTO sync_issues (id, at, kind, table_name, row_id, message) VALUES ('i10', ?, 'cancel_dropped', 'documents', 'd1', 'x')", [T]);
    db.run("INSERT INTO sync_issues (id, at, kind, table_name, row_id, message) VALUES ('i11', ?, 'delete_archived', 'customers', 'c1', 'x')", [T]);
    expect(() => db.run("INSERT INTO sync_issues (id, at, kind, table_name, row_id, message) VALUES ('i12', ?, 'nope', 'customers', 'c1', 'x')", [T])).toThrow();
    db.close();
  });

  it("lets a cancelled document free its source for another conversion", () => {
    const db = new Db(garageAt35());
    invoice(db, "a", 2, "d1", null);
    expect(() => invoice(db, "b", 3, "d1", null)).toThrow(/UNIQUE/);
    invoice(db, "c", 4, "d1", T);
    db.run("UPDATE documents SET cancelled_at = ? WHERE id = 'a'", [T]);
    invoice(db, "e", 5, "d1", null);
    expect(() => invoice(db, "f", 6, "d1", null)).toThrow(/UNIQUE/);
    db.close();
  });
});
