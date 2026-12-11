import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp, type App } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const today = () => dubaiDate(new Date().toISOString());
const dmy = (ymd: string) => `${ymd.slice(8)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
const MAPPING = { date: 0, description: 1, debit: 2, credit: 3, dateFormat: "dd/mm/yyyy", hasHeader: true };

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const supplier = (await call(app, "POST", "/api/suppliers", owner, { name: "Gulf Parts", termsDays: 30 })).body.supplier;
  let n = 0;
  const bill = async (netFils: number) =>
    (await call(app, "POST", "/api/bills", owner, {
      supplierId: supplier.id, supplierInvoiceNo: `B-${++n}`, billDate: addDays(today(), -5), lines: [{ accountId: RENT, description: "Rent", netFils, vat: "none" }],
    })).body.bill;
  const pay = async (amountFils: number, extra: Record<string, unknown> = {}) =>
    (await call(app, "POST", "/api/supplier-payments", owner, { supplierId: supplier.id, amountFils, method: "bank_transfer", paidFromAccountId: A.bank.id, ...extra })).body.payment;
  const edit = (id: string, body: Record<string, unknown>) =>
    call(app, "PUT", `/api/supplier-payments/${id}`, owner, { amountFils: 1000, method: "bank_transfer", paidFromAccountId: A.bank.id, paidAt: today(), ...body });
  const getBill = async (id: string) => (await call(app, "GET", `/api/bills/${id}`, owner)).body.bill;
  return { app, owner, supplier, bill, pay, edit, getBill };
}
const live = (app: App, id: string) => {
  postPending(app.db);
  return Object.fromEntries(app.db.all<{ code: string; d: number }>(
    `SELECT a.code, SUM(l.debit_fils - l.credit_fils) AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
     WHERE e.source_id = ? GROUP BY a.code HAVING d <> 0`, [id]).map((r) => [r.code, r.d]));
};

describe("supplier payments like Zoho", () => {
  it("edit amount reposts", async () => {
    const { app, pay, edit } = await garage();
    const p = await pay(5000);
    const res = await edit(p.id, { amountFils: 7000, reference: "TT-9" });
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({ number: p.number, amountFils: 7000, reference: "TT-9", unallocatedFils: 7000 });
    expect(live(app, p.id)).toEqual({ "2000": 7000, "1020": -7000 });
  });

  it("amount below allocated refused", async () => {
    const { bill, pay, edit } = await garage();
    const b = await bill(6000);
    const p = await pay(6000);
    expect(p.allocations.map((a: { id: string }) => a.id)).toEqual([b.id]);
    const res = await edit(p.id, { amountFils: 5000 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("AED 60.00 of this payment is applied to bills: remove those first");
  });

  it("delete makes bills owed again", async () => {
    const { app, owner, supplier, bill, pay, getBill } = await garage();
    const b = await bill(6000);
    const p = await pay(6000);
    expect((await getBill(b.id)).displayStatus).toBe("paid");
    expect((await call(app, "DELETE", `/api/supplier-payments/${p.id}`, owner)).status).toBe(200);
    expect((await getBill(b.id)).displayStatus).toBe("open");
    expect(live(app, p.id)).toEqual({});
    expect((await call(app, "GET", "/api/supplier-payments", owner)).body.payments).toEqual([]);
    expect((await call(app, "GET", `/api/suppliers/${supplier.id}`, owner)).body.supplier.balanceFils).toBe(6000);
  });

  it("replace allocations", async () => {
    const { app, owner, bill, pay, getBill } = await garage();
    const b1 = await bill(3000);
    const b2 = await bill(3000);
    const p = await pay(3000, { allocations: [{ target: "bill", id: b1.id, amountFils: 3000 }] });
    const res = await call(app, "PUT", `/api/supplier-payments/${p.id}/allocations`, owner, { allocations: [{ target: "bill", id: b2.id, amountFils: 2000 }] });
    expect(res.status).toBe(200);
    expect(res.body.payment.allocations.map((a: { id: string; amountFils: number }) => [a.id, a.amountFils])).toEqual([[b2.id, 2000]]);
    expect(res.body.payment.unallocatedFils).toBe(1000);
    expect((await getBill(b1.id)).displayStatus).toBe("open");
    expect((await getBill(b2.id)).displayStatus).toBe("partially_paid");
    const tooMuch = await call(app, "PUT", `/api/supplier-payments/${p.id}/allocations`, owner, { allocations: [{ target: "bill", id: b2.id, amountFils: 3500 }] });
    expect(tooMuch.status).toBe(400);
  });

  it("kept advance is not auto-applied", async () => {
    const { app, owner, bill, pay } = await garage();
    const b1 = await bill(3000);
    const p = await pay(3000);
    expect(p.allocations).toHaveLength(1);
    await call(app, "PUT", `/api/supplier-payments/${p.id}/allocations`, owner, { allocations: [] });
    await bill(2000);
    const after = (await call(app, "GET", `/api/supplier-payments/${p.id}`, owner)).body.payment;
    expect(after.unallocatedFils).toBe(3000);
    // Putting it all back to work again lets advances apply as before.
    await call(app, "PUT", `/api/supplier-payments/${p.id}/allocations`, owner, { allocations: [{ target: "bill", id: b1.id, amountFils: 3000 }] });
    expect(app.db.get("SELECT keep_advance FROM supplier_payments WHERE id = ?", [p.id])).toEqual({ keep_advance: 0 });
  });

  it("cleared cheque refused", async () => {
    const { app, owner, pay, edit } = await garage();
    const p = await pay(4000, { method: "cheque", chequeNo: "000123", chequeDate: today() });
    expect((await call(app, "POST", "/api/cheques/clearances", owner, { paymentIds: [p.id], date: today() })).status).toBe(200);
    const res = await edit(p.id, { amountFils: 4500, method: "cheque", chequeNo: "000123", chequeDate: today() });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This cheque has cleared: it can't be changed");
    expect((await call(app, "DELETE", `/api/supplier-payments/${p.id}`, owner)).status).toBe(409);
  });

  it("reconciled payment refused", async () => {
    const { app, owner, pay, edit } = await garage();
    const p = await pay(12345);
    postPending(app.db);
    await call(app, "PUT", `/api/money-accounts/${A.bank.id}/mapping`, owner, MAPPING);
    await call(app, "POST", `/api/money-accounts/${A.bank.id}/imports`, owner, { fileName: "s.csv", csv: `Date,Details,Debit,Credit\n${dmy(today())},Transfer,123.45,\n`, openingBalanceFils: 0 });
    const r = (await call(app, "GET", `/api/money-accounts/${A.bank.id}/reconcile`, owner)).body;
    expect((await call(app, "POST", `/api/bank-lines/${r.suggestions[0].bankLineId}/match`, owner, { journalLineId: r.suggestions[0].journalLineId })).status).toBe(200);
    const res = await edit(p.id, { amountFils: 20000 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("This is matched in bank reconciliation: unmatch it first");
    expect((await call(app, "DELETE", `/api/supplier-payments/${p.id}`, owner)).status).toBe(409);
  });

  it("locked payment refused", async () => {
    const { app, owner, pay, edit } = await garage();
    const p = await pay(1000, { paidAt: addDays(today(), -5) });
    app.db.run("INSERT INTO settings (key, value) VALUES ('books.lockDate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(addDays(today(), -3))]);
    expect((await edit(p.id, { paidAt: addDays(today(), -5), reference: "x" })).status).toBe(400);
    expect((await call(app, "DELETE", `/api/supplier-payments/${p.id}`, owner)).status).toBe(400);
  });
});
