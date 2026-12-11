import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp, type App } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const today = () => dubaiDate(new Date().toISOString());
const T = () => new Date().toISOString();

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Al Quoz Properties", termsDays: 30 })).body.supplier;
  return { app, owner, supplier };
}

/** The account balances (by code) of what an item has live in the books now: its entries net of reversals. */
const liveByCode = (app: App, sourceType: string, id: string) =>
  Object.fromEntries(app.db.all<{ code: string; d: number }>(
    `SELECT a.code, SUM(l.debit_fils - l.credit_fils) AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
     WHERE (e.source_type = ? AND e.source_id = ?) OR (e.source_type = 'reversal' AND e.source_id = ?) GROUP BY a.code HAVING d <> 0`,
    [sourceType, id, id]).map((r) => [r.code, r.d]));
const trialBalanced = (app: App) => app.db.get<{ d: number }>("SELECT SUM(debit_fils) - SUM(credit_fils) AS d FROM journal_lines")!.d;
const count = (app: App) => app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries")!.n;

async function rentBill(app: App, owner: string, supplierId: string) {
  return (await call(app, "POST", "/api/bills", owner, {
    supplierId, supplierInvoiceNo: "R-1", billDate: addDays(today(), -5), lines: [{ accountId: RENT, description: "Bay rent", netFils: 10000 }],
  })).body.bill;
}
const editLines = (app: App, table: string, id: string, lines: unknown[], set = "") =>
  app.db.run(`UPDATE ${table} SET lines_json = ?, updated_at = ?${set} WHERE id = ?`, [JSON.stringify(lines), T(), id]);

describe("editable items post by reverse-and-repost", () => {
  it("edited bill reposts", async () => {
    const { app, owner, supplier } = await garage();
    const bill = await rentBill(app, owner, supplier.id);
    expect(liveByCode(app, "supplier_bill", bill.id)).toEqual({ "6010": 10000, "1300": 500, "2000": -10500 });
    editLines(app, "supplier_bills", bill.id, [{ accountId: RENT, description: "Bay rent", netFils: 12000, vat: "standard", vatFils: 600 }], ", net_fils = 12000, vat_fils = 600, gross_fils = 12600");
    postPending(app.db);
    expect(liveByCode(app, "supplier_bill", bill.id)).toEqual({ "6010": 12000, "1300": 600, "2000": -12600 });
    expect(trialBalanced(app)).toBe(0);
    expect(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM books_dirty")!.n).toBe(0);
  });

  it("voided bill reverses on the bill's own date", async () => {
    const { app, owner, supplier } = await garage();
    const bill = await rentBill(app, owner, supplier.id);
    app.db.run("UPDATE supplier_bills SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?", [today(), T(), bill.id]);
    postPending(app.db);
    expect(liveByCode(app, "supplier_bill", bill.id)).toEqual({});
    expect(app.db.get("SELECT date, edit_reversal FROM journal_entries WHERE source_type = 'reversal' AND source_id = ?", [bill.id])).toEqual({ date: addDays(today(), -5), edit_reversal: 1 });
  });

  it("deleted expense reverses", async () => {
    const { app, owner } = await garage();
    const x = (await call(app, "POST", "/api/expenses", owner, { date: today(), accountId: CHARGES, description: "Fuel", netFils: 1000, paidFromAccountId: A.cash.id })).body.expense;
    expect(liveByCode(app, "expense", x.id)).toEqual({ "6030": 1000, "1300": 50, "1000": -1050 });
    app.db.run("UPDATE expenses SET deleted_at = ?, updated_at = ? WHERE id = ?", [T(), T(), x.id]);
    postPending(app.db);
    expect(liveByCode(app, "expense", x.id)).toEqual({});
  });

  it("an itemised expense posts each line", async () => {
    const { app, owner } = await garage();
    const x = (await call(app, "POST", "/api/expenses", owner, { date: today(), accountId: CHARGES, description: "Fuel", netFils: 1000, paidFromAccountId: A.cash.id })).body.expense;
    editLines(app, "expenses", x.id, [
      { accountId: CHARGES, description: "Fuel", netFils: 1000, vat: "standard", vatFils: 50 },
      { accountId: RENT, description: "Parking", netFils: 200, vat: "none", vatFils: 0 },
    ], ", net_fils = 1200, vat_fils = 50, gross_fils = 1250");
    postPending(app.db);
    expect(liveByCode(app, "expense", x.id)).toEqual({ "6030": 1000, "6010": 200, "1300": 50, "1000": -1250 });
  });

  it("edited payment reposts", async () => {
    const { app, owner, supplier } = await garage();
    await rentBill(app, owner, supplier.id);
    const p = (await call(app, "POST", "/api/supplier-payments", owner, { supplierId: supplier.id, amountFils: 4000, method: "bank_transfer", paidFromAccountId: A.bank.id })).body.payment;
    app.db.run("UPDATE supplier_payments SET method = 'cash', paid_from_account_id = ?, updated_at = ? WHERE id = ?", [A.cash.id, T(), p.id]);
    postPending(app.db);
    expect(liveByCode(app, "supplier_payment", p.id)).toEqual({ "2000": 4000, "1000": -4000 });
  });

  it("published manual journal posts, and an edit keeps its number and reposts", async () => {
    const { app } = await garage();
    const lines = [{ accountId: RENT, debitFils: 300, creditFils: 0 }, { accountId: A.cash.id, debitFils: 0, creditFils: 300 }];
    app.db.run(
      `INSERT INTO manual_journals (id, series, seq, number, date, narration, lines_json, status, created_at, updated_at)
       VALUES ('mj1', '', 1, 'MJ-00001', ?, 'Accrual', ?, 'published', ?, ?)`,
      [today(), JSON.stringify(lines), T(), T()],
    );
    postPending(app.db);
    expect(liveByCode(app, "manual", "mj1")).toEqual({ "6010": 300, "1000": -300 });
    app.db.run("UPDATE manual_journals SET narration = 'Accrual (rent)', updated_at = ? WHERE id = 'mj1'", [T()]);
    postPending(app.db);
    expect(app.db.get("SELECT narration FROM journal_entries WHERE source_type = 'manual' AND source_id = 'mj1' ORDER BY rowid DESC LIMIT 1")).toEqual({ narration: "Accrual (rent)" });
    expect(app.db.get("SELECT number FROM manual_journals WHERE id = 'mj1'")).toEqual({ number: "MJ-00001" });
  });

  it("legacy cancelled bill posts nothing new", async () => {
    const { app, owner, supplier } = await garage();
    const bill = await rentBill(app, owner, supplier.id);
    // As bills were cancelled before bills could be edited: the status and the bill's own cancel entry.
    app.db.run("UPDATE supplier_bills SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?", [today(), T(), bill.id]);
    app.db.run(
      `INSERT INTO journal_entries (id, series, seq, number, date, narration, source_type, source_id, post_key, created_at)
       VALUES ('legacy', 'L', 1, 'JV-L', ?, 'Cancelled', 'bill_cancel', ?, ?, ?)`,
      [today(), bill.id, `bill_cancel:${bill.id}`, T()],
    );
    const before = count(app);
    app.db.run("UPDATE supplier_bills SET notes = 'x', updated_at = ? WHERE id = ?", [T(), bill.id]);
    postPending(app.db);
    expect(count(app)).toBe(before);
  });

  it("draft bill posts nothing", async () => {
    const { app, supplier } = await garage();
    app.db.run(
      `INSERT INTO supplier_bills (id, supplier_id, supplier_invoice_no, bill_date, net_fils, vat_fils, gross_fils, status, lines_json, created_at, updated_at)
       VALUES ('d1', ?, 'D-1', ?, 100, 5, 105, 'draft', ?, ?, ?)`,
      [supplier.id, today(), JSON.stringify([{ accountId: RENT, description: "x", netFils: 100, vat: "standard", vatFils: 5 }]), T(), T()],
    );
    app.db.run("UPDATE supplier_bills SET notes = 'x' WHERE id = 'd1'");
    postPending(app.db);
    expect(liveByCode(app, "supplier_bill", "d1")).toEqual({});
  });
});

describe("the VAT return counts what each entry posted", () => {
  it("an edited bill's box 9 follows the edit; a voided one comes off", async () => {
    const { app, owner, supplier } = await garage();
    const bill = await rentBill(app, owner, supplier.id);
    const from = addDays(today(), -5);
    const box9 = async () => {
      postPending(app.db);
      const r = (await call(app, "GET", `/api/vat/return?from=${from}&to=${today()}`, owner)).body;
      const b = r.boxes.find((x: { key: string }) => x.key === "9");
      return [b.amountFils, b.vatFils];
    };
    expect(await box9()).toEqual([10000, 500]);
    editLines(app, "supplier_bills", bill.id, [
      { accountId: RENT, description: "Bay rent", netFils: 12000, vat: "standard", vatFils: 600 },
      { accountId: CHARGES, description: "Fee", netFils: 1000, vat: "none", vatFils: 0 },
    ], ", net_fils = 13000, vat_fils = 600, gross_fils = 13600");
    expect(await box9()).toEqual([12000, 600]);
    app.db.run("UPDATE supplier_bills SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?", [today(), T(), bill.id]);
    expect(await box9()).toEqual([0, 0]);
  });
});
