import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SYSTEM_ACCOUNTS as A } from "@ffgp/shared";
import { Db } from "../src/db";
import { SCHEMA_VERSION } from "../src/migrations";
import { tempDir } from "./helpers";

const T = "2026-12-01T08:00:00.000Z";
const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const PHOTO = "data:image/png;base64,iVBORw0KGgo=";

function garageAt36(): string {
  const file = join(tempDir(), "garage.db");
  const db = new Db(file, { migrateTo: 36 });
  db.run("INSERT INTO suppliers (id, name, created_at, updated_at) VALUES ('s1', 'Al Quoz Properties', ?, ?)", [T, T]);
  db.run(
    `INSERT INTO supplier_bills (id, supplier_id, supplier_invoice_no, bill_date, net_fils, vat_fils, gross_fils, status, created_at, updated_at)
     VALUES ('b1', 's1', 'R-1', '2026-12-01', 12000, 500, 12500, 'posted', ?, ?), ('b2', 's1', 'R-2', '2026-12-01', 100, 5, 105, 'cancelled', ?, ?)`,
    [T, T, T, T],
  );
  db.run(
    `INSERT INTO supplier_bill_lines (id, bill_id, position, account_id, description, net_fils, vat, vat_fils)
     VALUES ('bl2', 'b1', 1, ?, 'Admin fee', 2000, 'none', 0), ('bl1', 'b1', 0, ?, 'Bay rent', 10000, 'standard', 500), ('bl3', 'b2', 0, ?, 'x', 100, 'standard', 5)`,
    [CHARGES, RENT, RENT],
  );
  db.run(
    `INSERT INTO expenses (id, series, seq, number, date, account_id, description, net_fils, vat, vat_fils, gross_fils, paid_from_account_id, photo, created_at)
     VALUES ('x1', '', 1, 'EX-00001', '2026-12-02', ?, 'Fuel', 1000, 'standard', 50, 1050, ?, ?, ?)`,
    [CHARGES, A.cash.id, PHOTO, T],
  );
  db.run(
    `INSERT INTO supplier_payments (id, series, seq, number, supplier_id, amount_fils, method, paid_from_account_id, paid_at, created_at)
     VALUES ('p1', '', 1, 'PV-00001', 's1', 5000, 'bank_transfer', ?, '2026-12-03', ?)`,
    [A.bank.id, T],
  );
  const lines = JSON.stringify([{ accountId: RENT, debitFils: 300, creditFils: 0 }, { accountId: A.cash.id, debitFils: 0, creditFils: 300 }]);
  db.run("INSERT INTO journal_drafts (id, kind, date, narration, lines_json, created_at, updated_at) VALUES ('d1', 'manual', '2026-12-04', 'Accrual', ?, ?, ?)", [lines, T, T]);
  db.run("INSERT INTO journal_drafts (id, kind, date, narration, lines_json, created_at, updated_at) VALUES ('o1', 'opening', '2026-11-30', 'Opening', '[]', ?, ?)", [T, T]);
  // A posted manual journal (from draft d0) and one that was reversed.
  for (const [id, seq, src] of [["e1", 7, "d0"], ["e2", 8, "d9"]] as const) {
    db.run(
      `INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, source_id, post_key, created_at)
       VALUES (?, '', ?, ?, '2026-12-05', 'Prepaid rent', 'manual', ?, ?, ?)`,
      [id, seq, `JV-0000${seq}`, src, `manual:${src}`, T],
    );
    db.run("INSERT INTO journal_lines (id, entry_id, position, account_id, debit_fils, credit_fils, vat_box) VALUES (?, ?, 0, ?, 700, 0, 'zero_rated')", [`${id}a`, id, RENT]);
    db.run("INSERT INTO journal_lines (id, entry_id, position, account_id, debit_fils, credit_fils) VALUES (?, ?, 1, ?, 0, 700)", [`${id}b`, id, A.bank.id]);
  }
  db.run(
    `INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, source_id, post_key, reverses_id, created_at)
     VALUES ('e3', '', 9, 'JV-00009', '2026-12-06', 'Reversal', 'reversal', 'e2', 'reversal:e2', 'e2', ?)`,
    [T],
  );
  db.run(
    "INSERT INTO roles (id, name, permissions, max_discount_pct, built_in, created_at, updated_at) VALUES ('custom', 'Custom', ?, 0, NULL, ?, ?)",
    [JSON.stringify({ areas: { payables: "edit" }, rights: [] }), T, T],
  );
  db.close();
  return file;
}

const rights = (db: Db, id: string) => (JSON.parse(db.get<{ permissions: string }>("SELECT permissions FROM roles WHERE id = ?", [id])!.permissions) as { rights: string[] }).rights;

describe("migration 37: books edit like Zoho", () => {
  it("finds the entries that reverse one by an index (edit history is checked for every ledger line)", () => {
    const db = new Db(garageAt36());
    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT 1 FROM journal_entries h WHERE h.reverses_id = 'x' AND h.edit_reversal = 1").map((r) => r.detail).join(" ");
    db.close();
    expect(plan).toMatch(/USING (COVERING )?INDEX/);
  });

  it("moves bill lines into lines_json, in position order, revision 0", () => {
    const db = new Db(garageAt36());
    const b1 = db.get<{ lines_json: string; revision: number; status: string; deleted_at: string | null }>("SELECT lines_json, revision, status, deleted_at FROM supplier_bills WHERE id = 'b1'")!;
    expect(JSON.parse(b1.lines_json)).toEqual([
      { accountId: RENT, description: "Bay rent", netFils: 10000, vat: "standard", vatFils: 500 },
      { accountId: CHARGES, description: "Admin fee", netFils: 2000, vat: "none", vatFils: 0 },
    ]);
    expect(b1).toMatchObject({ revision: 0, status: "posted", deleted_at: null });
    expect(db.get("SELECT status FROM supplier_bills WHERE id = 'b2'")).toEqual({ status: "cancelled" });
    db.run("UPDATE supplier_bills SET status = 'draft' WHERE id = 'b1'");
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM supplier_bill_lines")!.n).toBe(3);
    db.close();
  });

  it("gives expenses one line and turns the photo into an attachment", () => {
    const db = new Db(garageAt36());
    const x = db.get<{ lines_json: string; updated_at: string }>("SELECT lines_json, updated_at FROM expenses WHERE id = 'x1'")!;
    expect(JSON.parse(x.lines_json)).toEqual([{ accountId: CHARGES, description: "Fuel", netFils: 1000, vat: "standard", vatFils: 50 }]);
    expect(x.updated_at).toBe(T);
    expect(db.get("SELECT id, owner_type, owner_id, file_name, mime, data_base64 FROM attachments")).toEqual({
      id: "photo-x1", owner_type: "expense", owner_id: "x1", file_name: "receipt.png", mime: "image/png", data_base64: "iVBORw0KGgo=",
    });
    expect(db.get("SELECT revision, keep_advance, deleted_at FROM supplier_payments WHERE id = 'p1'")).toEqual({ revision: 0, keep_advance: 0, deleted_at: null });
    db.close();
  });

  it("moves manual drafts and posted (unreversed) manual journals into manual_journals", () => {
    const db = new Db(garageAt36());
    const rows = db.all<{ id: string; series: string; seq: number | null; number: string | null; status: string; lines_json: string }>(
      "SELECT id, series, seq, number, status, lines_json FROM manual_journals ORDER BY id",
    );
    expect(rows.map((r) => [r.id, r.series, r.seq, r.number, r.status])).toEqual([
      ["d0", "legacy", null, "JV-00007", "published"],
      ["d1", "", null, null, "draft"],
    ]);
    expect(JSON.parse(rows[0]!.lines_json)[0]).toMatchObject({ accountId: RENT, debitFils: 700, creditFils: 0, vatBox: "zero_rated" });
    expect(db.all("SELECT id, kind FROM journal_drafts")).toEqual([{ id: "o1", kind: "opening" }]);
    expect(db.get("SELECT edit_reversal, fingerprint FROM journal_entries WHERE id = 'e1'")).toEqual({ edit_reversal: 0, fingerprint: null });
    db.close();
  });

  it("gives Delete & void to the built-in Admin / Accountant and Admin roles only", () => {
    const db = new Db(garageAt36());
    expect(rights(db, "accountant")).toContain("books.delete");
    expect(rights(db, "admin")).toContain("books.delete");
    expect(rights(db, "advisor")).not.toContain("books.delete");
    expect(rights(db, "custom")).toEqual([]);
    expect(db.get("SELECT MAX(id) AS v FROM schema_migrations")).toEqual({ v: 38 });
    expect(SCHEMA_VERSION).toBe(38);
    db.close();
  });
});

describe("migration 37: changes a linked PC logged before it", () => {
  it("bills carry their lines, bill lines go, manual drafts become manual journals", () => {
    // A database at 36 with change_log rows as a linked PC would have them.
    const at36 = join(tempDir(), "garage36.db");
    const db = new Db(at36, { migrateTo: 36 });
    db.run("INSERT INTO suppliers (id, name, created_at, updated_at) VALUES ('s1', 'S', ?, ?)", [T, T]);
    db.run(
      `INSERT INTO supplier_bills (id, supplier_id, supplier_invoice_no, bill_date, net_fils, vat_fils, gross_fils, status, created_at, updated_at)
       VALUES ('b1', 's1', 'R-1', '2026-12-01', 10000, 500, 10500, 'posted', ?, ?)`,
      [T, T],
    );
    db.run("INSERT INTO supplier_bill_lines (id, bill_id, position, account_id, description, net_fils, vat, vat_fils) VALUES ('bl1', 'b1', 0, ?, 'Rent', 10000, 'standard', 500)", [RENT]);
    db.run("INSERT INTO journal_drafts (id, kind, date, narration, lines_json, created_at, updated_at) VALUES ('d1', 'manual', '2026-12-04', 'Accrual', '[]', ?, ?)", [T, T]);
    const log = (table: string, row: string, op: string, data: unknown, changed: string | null = null) =>
      db.run("INSERT INTO change_log (origin, origin_seq, table_name, row_id, op, data, changed, at) VALUES ('local', NULL, ?, ?, ?, ?, ?, ?)", [table, row, op, JSON.stringify(data), changed, T]);
    log("supplier_bills", "b1", "insert", { id: "b1", supplier_id: "s1", status: "posted" });
    log("supplier_bill_lines", "bl1", "insert", { id: "bl1" });
    log("journal_drafts", "d1", "update", { id: "d1", kind: "manual" }, '["narration"]');
    db.close();
    const now = new Db(at36);
    const rows = now.all<{ table_name: string; row_id: string; op: string; data: string }>("SELECT table_name, row_id, op, data FROM change_log ORDER BY seq");
    expect(rows.map((r) => [r.table_name, r.row_id, r.op])).toEqual([["supplier_bills", "b1", "insert"], ["manual_journals", "d1", "insert"]]);
    expect(JSON.parse(JSON.parse(rows[0]!.data).lines_json)).toEqual([{ accountId: RENT, description: "Rent", netFils: 10000, vat: "standard", vatFils: 500 }]);
    expect(JSON.parse(rows[1]!.data)).toMatchObject({ id: "d1", status: "draft", narration: "Accrual" });
    now.close();
  });
});
