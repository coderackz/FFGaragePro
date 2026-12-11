import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp, type App } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const today = () => dubaiDate(new Date().toISOString());
const dmy = (ymd: string) => `${ymd.slice(8)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
const MAPPING = { date: 0, description: 1, debit: 2, credit: 3, dateFormat: "dd/mm/yyyy", hasHeader: true };

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const save = (body: Record<string, unknown>, id?: string) =>
    call(app, id ? "PUT" : "POST", id ? `/api/expenses/${id}` : "/api/expenses", owner, { date: today(), paidFromAccountId: A.cash.id, ...body });
  return { app, owner, save };
}
const live = (app: App, id: string) => {
  postPending(app.db);
  return Object.fromEntries(app.db.all<{ code: string; d: number }>(
    `SELECT a.code, SUM(l.debit_fils - l.credit_fils) AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
     WHERE e.source_id = ? GROUP BY a.code HAVING d <> 0`, [id]).map((r) => [r.code, r.d]));
};
const FUEL = { accountId: CHARGES, description: "Fuel", netFils: 1000 };
const PARKING = { accountId: RENT, description: "Parking", netFils: 200, vat: "none" };

describe("expenses like Zoho", () => {
  it("itemised expense posts each line", async () => {
    const { app, save } = await garage();
    const res = await save({ lines: [FUEL, PARKING], payee: "ENOC" });
    expect(res.status).toBe(200);
    expect(res.body.expense).toMatchObject({ netFils: 1200, vatFils: 50, grossFils: 1250, description: "Fuel", payee: "ENOC" });
    expect(res.body.expense.lines.map((l: { description: string; vatFils: number }) => [l.description, l.vatFils])).toEqual([["Fuel", 50], ["Parking", 0]]);
    expect(live(app, res.body.expense.id)).toEqual({ "6030": 1000, "6010": 200, "1300": 50, "1000": -1250 });
  });

  it("one-line expense input still works", async () => {
    const { app, save } = await garage();
    const res = await save({ accountId: CHARGES, description: "Fuel", netFils: 1000 });
    expect(res.body.expense.lines).toHaveLength(1);
    expect(live(app, res.body.expense.id)).toEqual({ "6030": 1000, "1300": 50, "1000": -1050 });
  });

  it("edit reposts and keeps the number", async () => {
    const { app, save } = await garage();
    const x = (await save({ lines: [FUEL] })).body.expense;
    const res = await save({ lines: [{ ...FUEL, netFils: 2000 }], paidFromAccountId: A.bank.id }, x.id);
    expect(res.status).toBe(200);
    expect(res.body.expense).toMatchObject({ number: x.number, grossFils: 2100, revision: 1 });
    expect(live(app, x.id)).toEqual({ "6030": 2000, "1300": 100, "1020": -2100 });
  });

  it("delete reverses", async () => {
    const { app, owner, save } = await garage();
    const x = (await save({ lines: [FUEL] })).body.expense;
    expect((await call(app, "DELETE", `/api/expenses/${x.id}`, owner)).status).toBe(200);
    expect(live(app, x.id)).toEqual({});
    expect((await call(app, "GET", "/api/expenses", owner)).body.expenses).toEqual([]);
  });

  it("bank-line expense delete", async () => {
    const { app, owner } = await garage();
    await call(app, "PUT", `/api/money-accounts/${A.bank.id}/mapping`, owner, MAPPING);
    await call(app, "POST", `/api/money-accounts/${A.bank.id}/imports`, owner, { fileName: "s.csv", csv: `Date,Details,Debit,Credit\n${dmy(today())},Fee,10.00,\n`, openingBalanceFils: 0 });
    const line = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body.lines[0];
    const made = (await call(app, "POST", `/api/bank-lines/${line.id}/expense`, owner, { accountId: CHARGES, vat: "none", description: "Fee" })).body;
    expect(made.matched).toBe(true);
    const refused = await call(app, "DELETE", `/api/expenses/${made.expense.id}`, owner);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("This is matched in bank reconciliation: unmatch it first");
    expect((await call(app, "PUT", `/api/expenses/${made.expense.id}`, owner, { date: today(), paidFromAccountId: A.bank.id, lines: [{ ...FUEL, netFils: 900 }] })).status).toBe(409);
    await call(app, "POST", `/api/bank-lines/${line.id}/unmatch`, owner);
    expect((await call(app, "DELETE", `/api/expenses/${made.expense.id}`, owner)).status).toBe(200);
    expect(app.db.get("SELECT expense_id, matched_line_id FROM bank_lines WHERE id = ?", [line.id])).toEqual({ expense_id: null, matched_line_id: null });
  });

  it("a bank-line expense unmatched stays unmatched when the page reloads, and can be deleted", async () => {
    const { app, owner } = await garage();
    await call(app, "PUT", `/api/money-accounts/${A.bank.id}/mapping`, owner, MAPPING);
    await call(app, "POST", `/api/money-accounts/${A.bank.id}/imports`, owner, { fileName: "s.csv", csv: `Date,Details,Debit,Credit\n${dmy(today())},Fee,10.00,\n`, openingBalanceFils: 0 });
    const line = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body.lines[0];
    const made = (await call(app, "POST", `/api/bank-lines/${line.id}/expense`, owner, { accountId: CHARGES, vat: "none", description: "Fee" })).body;
    await call(app, "POST", `/api/bank-lines/${line.id}/unmatch`, owner);
    const view = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body;
    expect(view.lines[0].matchedLineId).toBeNull();
    expect((await call(app, "DELETE", `/api/expenses/${made.expense.id}`, owner)).status).toBe(200);
  });

  it("a bank-line expense edited after unmatching is suggested against its new entry", async () => {
    const { app, owner } = await garage();
    await call(app, "PUT", `/api/money-accounts/${A.bank.id}/mapping`, owner, MAPPING);
    await call(app, "POST", `/api/money-accounts/${A.bank.id}/imports`, owner, { fileName: "s.csv", csv: `Date,Details,Debit,Credit\n${dmy(today())},Fee,10.00,\n`, openingBalanceFils: 0 });
    const line = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body.lines[0];
    const made = (await call(app, "POST", `/api/bank-lines/${line.id}/expense`, owner, { accountId: CHARGES, vat: "none", description: "Fee" })).body;
    await call(app, "POST", `/api/bank-lines/${line.id}/unmatch`, owner);
    await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner);
    expect((await call(app, "PUT", `/api/expenses/${made.expense.id}`, owner, { date: today(), paidFromAccountId: A.bank.id, lines: [{ accountId: RENT, description: "Fee", netFils: 1000, vat: "none" }] })).status).toBe(200);
    postPending(app.db);
    const r = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body;
    const newLine = app.db.get<{ id: string }>(
      `SELECT l.id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source_type = 'expense' AND e.source_id = ? AND l.account_id = ?
       AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.reverses_id = e.id) AND e.edit_reversal = 0`, [made.expense.id, A.bank.id])!;
    expect(r.suggestions).toEqual([{ bankLineId: line.id, journalLineId: newLine.id }]);
  });

  it("an edited bank expense reconciles: its edit history needs no statement line", async () => {
    const { app, owner, save } = await garage();
    await call(app, "PUT", `/api/money-accounts/${A.bank.id}/mapping`, owner, MAPPING);
    const x = (await save({ paidFromAccountId: A.bank.id, lines: [{ accountId: CHARGES, description: "Fee", netFils: 1000, vat: "none" }] })).body.expense;
    postPending(app.db);
    expect((await save({ paidFromAccountId: A.bank.id, lines: [{ accountId: RENT, description: "Fee", netFils: 1000, vat: "none" }] }, x.id)).status).toBe(200);
    postPending(app.db);
    await call(app, "POST", `/api/money-accounts/${A.bank.id}/imports`, owner, { fileName: "s.csv", csv: `Date,Details,Debit,Credit\n${dmy(today())},Fee,10.00,\n`, openingBalanceFils: 0 });
    const r = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body;
    expect(r.unmatchedBookLines).toHaveLength(1);
    const liveLine = app.db.get<{ id: string }>(
      `SELECT l.id FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source_id = ? AND l.account_id = ? AND e.edit_reversal = 0
       AND NOT EXISTS (SELECT 1 FROM journal_entries x WHERE x.reverses_id = e.id)`, [x.id, A.bank.id])!;
    expect(r.suggestions).toEqual([{ bankLineId: r.lines[0].id, journalLineId: liveLine.id }]);
    await call(app, "POST", `/api/bank-lines/${r.lines[0].id}/match`, owner, { journalLineId: liveLine.id });
    expect((await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body.reconciled).toBe(true);
  });

  it("locked expense refused", async () => {
    const { app, owner, save } = await garage();
    const x = (await save({ lines: [FUEL], date: addDays(today(), -5) })).body.expense;
    app.db.run("INSERT INTO settings (key, value) VALUES ('books.lockDate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(addDays(today(), -3))]);
    expect((await save({ lines: [FUEL], date: addDays(today(), -5), payee: "x" }, x.id)).status).toBe(400);
    expect((await call(app, "DELETE", `/api/expenses/${x.id}`, owner)).status).toBe(400);
  });

  it("clone takes a new number", async () => {
    const { app, owner, save } = await garage();
    const x = (await save({ lines: [FUEL, PARKING], date: addDays(today(), -5) })).body.expense;
    const res = await call(app, "POST", `/api/expenses/${x.id}/clone`, owner);
    expect(res.status).toBe(200);
    expect(res.body.expense).toMatchObject({ date: today(), grossFils: 1250 });
    expect(res.body.expense.number).not.toBe(x.number);
  });

  it("bulk delete", async () => {
    const { app, owner, save } = await garage();
    const a = (await save({ lines: [FUEL] })).body.expense;
    const b = (await save({ lines: [PARKING] })).body.expense;
    const res = await call(app, "POST", "/api/expenses/bulk", owner, { action: "delete", ids: [a.id, b.id] });
    expect(res.body).toEqual({ done: [a.id, b.id], failed: [] });
  });
});
