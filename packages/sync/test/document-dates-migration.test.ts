import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "@ffgp/server";
import { installCapture, localChanges } from "../src/index";
import { tempDir } from "./helpers";

const T = "2026-11-01T22:30:00.000Z"; // 2 November in Dubai

describe("migration 33 on a linked PC", () => {
  it("gives existing records their Dubai day without sending that as a change, and syncs the new dates afterwards", () => {
    const file = join(tempDir(), "garage.db");
    const old = new Db(file, { migrateTo: 32 });
    installCapture(old, "local");
    old.run("INSERT INTO customers (id, kind, name, created_at, updated_at) VALUES ('c1', 'individual', 'Ahmed', ?, ?)", [T, T]);
    old.run("INSERT INTO documents (id, type, seq, number, status, customer_id, created_at, updated_at) VALUES ('j1', 'jobcard', 1, 'JC-00001', 'approved', 'c1', ?, ?)", [T, T]);
    old.run("INSERT INTO documents (id, type, seq, number, status, customer_id, created_at, updated_at) VALUES ('d1', 'invoice', 1, 'INV-00001', 'draft', 'c1', ?, ?)", [T, T]);
    old.run(
      "INSERT INTO documents (id, type, seq, number, status, customer_id, issued_at, created_at, updated_at) VALUES ('i1', 'invoice', 2, 'INV-00002', 'issued', 'c1', ?, ?, ?)",
      ["2026-11-05T21:00:00.000Z", T, T],
    );
    old.run("INSERT INTO suppliers (id, name, created_at, updated_at) VALUES ('s1', 'Parts Co', ?, ?)", [T, T]);
    old.run("INSERT INTO purchase_orders (id, seq, number, supplier_id, status, created_at, updated_at) VALUES ('p1', 1, 'PO-00001', 's1', 'sent', ?, ?)", [T, T]);
    old.run("INSERT INTO purchase_orders (id, seq, number, supplier_id, status, created_at, updated_at) VALUES ('p2', 2, 'PO-00002', 's1', 'draft', ?, ?)", [T, T]);
    const before = localChanges(old, 0).length;
    old.close();

    const db = new Db(file);
    expect(db.all("SELECT id, doc_date FROM documents ORDER BY id")).toEqual([
      { id: "d1", doc_date: null }, // a draft invoice: the day it's issued
      { id: "i1", doc_date: "2026-11-06" },
      { id: "j1", doc_date: "2026-11-02" },
    ]);
    expect(db.all("SELECT id, order_date FROM purchase_orders ORDER BY id")).toEqual([{ id: "p1", order_date: "2026-11-02" }, { id: "p2", order_date: null }]);
    expect(localChanges(db, 0).length).toBe(before);
    installCapture(db, "local");
    db.run("UPDATE documents SET promised_date = '2026-11-04' WHERE id = 'j1'");
    expect(localChanges(db, 0).at(-1)!.data).toHaveProperty("promised_date", "2026-11-04");
    db.run("UPDATE purchase_orders SET expected_date = '2026-11-09' WHERE id = 'p1'");
    expect(localChanges(db, 0).at(-1)!.data).toHaveProperty("expected_date", "2026-11-09");
    db.close();
  });
});
