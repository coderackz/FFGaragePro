import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db";
import { SCHEMA_VERSION } from "../src/migrations";
import { call, makeApp, setUp, tempDir } from "./helpers";

const T = "2026-12-01T08:00:00.000Z";

function garageAt37(): string {
  const file = join(tempDir(), "garage.db");
  const db = new Db(file, { migrateTo: 37 });
  for (const [i, name] of ["Cash", " walk-in ", "CASH CUSTOMER", "Walk in", "Cashew Trading"].entries()) {
    db.run("INSERT INTO customers (id, kind, name, created_at, updated_at) VALUES (?, 'individual', ?, ?, ?)", [`c${i}`, name, T, T]);
  }
  db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, post_key, created_at) VALUES ('e1', '', 1, 'JV-00001', '2026-12-01', 'x', 'manual', 'k1', ?)", [T]);
  db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, post_key, reverses_id, edit_reversal, fingerprint, vat_net_fils, created_at) VALUES ('e2', '', 2, 'JV-00002', '2026-12-01', 'y', 'reversal', 'k2', 'e1', 1, 'fp', 40, ?)", [T]);
  for (const [rowid, id] of [[5, "i5"], [9, "i9"]] as const) {
    db.run("INSERT INTO sync_issues (rowid, id, at, kind, table_name, row_id, message) VALUES (?, ?, ?, 'apply_failed', 'documents', 'd1', 'x')", [rowid, id, T]);
  }
  expect(() => db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, created_at) VALUES ('e3', '', 3, 'JV-00003', '2026-12-01', 'x', 'credit_transfer', ?)", [T])).toThrow(/CHECK/);
  db.close();
  return file;
}

describe("migration 38: refunds, held credit, walk-in customers", () => {
  it("ticks walk-in for the usual cash names only", () => {
    const db = new Db(garageAt37());
    expect(db.all("SELECT id, walk_in FROM customers ORDER BY id")).toEqual([
      { id: "c0", walk_in: 1 }, { id: "c1", walk_in: 1 }, { id: "c2", walk_in: 1 }, { id: "c3", walk_in: 1 }, { id: "c4", walk_in: 0 },
    ]);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(38);
    db.close();
  });

  it("adds the columns and the credit_transfers table", () => {
    const db = new Db(garageAt37());
    db.run("INSERT INTO documents (id, type, series, seq, number, status, customer_id, net_fils, vat_fils, gross_fils, created_at, updated_at) VALUES ('d1', 'invoice', '', 1, 'INV-1', 'draft', 'c0', 0, 0, 0, ?, ?)", [T, T]);
    db.run("INSERT INTO document_lines (id, document_id, position, kind, description, qty, unit_price_fils, net_fils, vat_fils, gross_fils) VALUES ('l1', 'd1', 0, 'part', 'F', 1, 0, 0, 0, 0)");
    expect(db.get("SELECT reissue_of, held_fils FROM documents WHERE id = 'd1'")).toEqual({ reissue_of: null, held_fils: 0 });
    expect(db.get("SELECT no_return FROM document_lines WHERE id = 'l1'")).toEqual({ no_return: 0 });
    db.run("INSERT INTO credit_transfers (id, from_customer_id, to_customer_id, amount_fils, created_at) VALUES ('t1', 'c0', 'c1', 100, ?)", [T]);
    expect(() => db.run("INSERT INTO credit_transfers (id, from_customer_id, to_customer_id, amount_fils, created_at) VALUES ('t2', 'c0', 'c1', 0, ?)", [T])).toThrow(/CHECK/);
    expect(db.all("SELECT name FROM pragma_table_info('receipts') WHERE name IN ('reason', 'document_id') ORDER BY name")).toEqual([{ name: "document_id" }, { name: "reason" }]);
    db.close();
  });

  it("accepts the new journal source and sync issue kind and keeps what was there", () => {
    const file = garageAt37();
    const before = new Db(file, { migrateTo: 37 });
    const entries = before.all("SELECT * FROM journal_entries ORDER BY id");
    const issues = before.all("SELECT rowid, * FROM sync_issues ORDER BY rowid");
    before.close();
    const db = new Db(file);
    expect(db.all("SELECT * FROM journal_entries ORDER BY id")).toEqual(entries);
    expect(db.all("SELECT rowid, * FROM sync_issues ORDER BY rowid")).toEqual(issues);
    expect(() => db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, post_key, created_at) VALUES ('e9', '', 9, 'JV-9', '2026-12-01', 'x', 'manual', 'k1', ?)", [T])).toThrow(/UNIQUE/);
    expect(() => db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, created_at) VALUES ('e8', '', 1, 'JV-8', '2026-12-01', 'x', 'manual', ?)", [T])).toThrow(/UNIQUE/);
    expect(db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('documents_reissue_of', 'receipts_document', 'credit_transfers_from', 'credit_transfers_to', 'credit_transfers_document') ORDER BY name"))
      .toHaveLength(5);
    db.run("INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, created_at) VALUES ('e3', '', 3, 'JV-00003', '2026-12-01', 'x', 'credit_transfer', ?)", [T]);
    db.run("INSERT INTO sync_issues (id, at, kind, table_name, row_id, message) VALUES ('i10', ?, 'held_credit_short', 'documents', 'd1', 'x')", [T]);
    expect(db.get("SELECT id, number, source_type, post_key, reverses_id, edit_reversal, fingerprint, vat_net_fils FROM journal_entries WHERE id = 'e2'"))
      .toEqual({ id: "e2", number: "JV-00002", source_type: "reversal", post_key: "k2", reverses_id: "e1", edit_reversal: 1, fingerprint: "fp", vat_net_fils: 40 });
    expect(db.get("SELECT source_type, post_key FROM journal_entries WHERE id = 'e1'")).toEqual({ source_type: "manual", post_key: "k1" });
    expect(db.all("SELECT rowid, id, kind FROM sync_issues WHERE id IN ('i5', 'i9') ORDER BY rowid")).toEqual([{ rowid: 5, id: "i5", kind: "apply_failed" }, { rowid: 9, id: "i9", kind: "apply_failed" }]);
    expect(db.all("SELECT name FROM pragma_index_list('journal_entries') WHERE origin = 'c' ORDER BY name")).toEqual([{ name: "journal_entries_date" }, { name: "journal_entries_reverses" }, { name: "journal_entries_source" }]);
    db.close();
  });
});

describe("customers: walk-in flag", () => {
  it("stores walkIn on create and returns it everywhere", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const made = await call(app, "POST", "/api/customers", owner, { name: "Cash", walkIn: true });
    expect(made.body.customer.walkIn).toBe(true);
    const id = made.body.customer.id;
    expect((await call(app, "GET", `/api/customers/${id}`, owner)).body.customer.walkIn).toBe(true);
    const plain = await call(app, "POST", "/api/customers", owner, { name: "Walk-in" });
    expect(plain.body.customer.walkIn).toBe(false);
    expect((await call(app, "PATCH", `/api/customers/${id}`, owner, { phone: "050 1" })).body.customer.walkIn).toBe(true);
    expect((await call(app, "PATCH", `/api/customers/${id}`, owner, { walkIn: false })).body.customer.walkIn).toBe(false);
    expect((await call(app, "GET", "/api/customers", owner)).body.customers.every((c: any) => typeof c.walkIn === "boolean")).toBe(true);
  });
});
