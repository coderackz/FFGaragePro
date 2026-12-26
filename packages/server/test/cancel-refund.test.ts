import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { buildApp } from "../src/app";
import { addUser, call, createPart, makeApp, onHand, setUp, tempDir } from "./helpers";

const today = () => dubaiDate(new Date().toISOString());
const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const part = (partId: string, qty: number) => ({ kind: "part", partId, description: "Oil filter", qty, unitPriceFils: 5000, discountPct: 0 });

/** A garage like cancel-invoice's, with a card/cash payer and a walk-in customer. */
async function world() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: today() })).status).toBe(200);
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true })).body.customer;
  const walkIn = (await call(app, "POST", "/api/customers", owner, { name: "Cash", walkIn: true })).body.customer;
  const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 10, unitCostFils: 2000 });
  const invoice = async (lines: unknown[], customerId = customer.id) => {
    const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId, lines })).body.document;
    return (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
  };
  const pay = (amountFils: number, method = "cash", customerId = customer.id) => call(app, "POST", "/api/receipts", owner, { customerId, amountFils, method });
  const cancel = (id: string, body: Record<string, unknown> = {}, token = owner) =>
    call(app, "POST", `/api/documents/${id}/cancel`, token, { remark: "Customer returned the car", ...body });
  const balance = async (id = customer.id) => (await call(app, "GET", `/api/customers/${id}`, owner)).body.customer;
  const entry = (postKey: string) => {
    postPending(app.db);
    return app.db.all<{ code: string; debit: number; credit: number }>(
      `SELECT a.code, l.debit_fils AS debit, l.credit_fils AS credit FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
       JOIN accounts a ON a.id = l.account_id WHERE e.post_key = ? ORDER BY a.code`, [postKey]);
  };
  const net = (code: string) => {
    postPending(app.db);
    return app.db.get<{ n: number }>(
      "SELECT COALESCE(SUM(l.debit_fils - l.credit_fils), 0) AS n FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code = ?", [code])!.n;
  };
  return { app, owner, customer, walkIn, filter, invoice, pay, cancel, balance, entry, net };
}
const refundOf = (fils: number, method = "cash", date = today()) => ({ money: "refund", refund: { amountFils: fils, method, date } });

describe("cancelling a paid invoice: what happens to the money", () => {
  it("refund it now in another method", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 1)]);
    expect(inv.totals.grossFils).toBe(15750);
    await w.pay(15750, "card");
    const res = await w.cancel(inv.id, refundOf(15750));
    expect(res.status).toBe(200);
    const c = await w.balance();
    expect([c.balanceFils, c.creditFils]).toEqual([0, 0]);
    const r = w.app.db.get<{ id: string; number: string; amount_fils: number; method: string; reason: string; document_id: string }>(
      "SELECT * FROM receipts WHERE amount_fils < 0")!;
    expect(r).toMatchObject({ amount_fils: -15750, method: "cash", reason: "Customer returned the car", document_id: inv.id });
    // The window prints its voucher from the refund's receipt.
    expect(res.body.refundId).toBe(r.id);
    expect((await call(w.app, "GET", `/api/receipts/${r.id}`, w.owner)).body.receipt).toMatchObject({ reason: "Customer returned the car", documentNumber: inv.number });
    expect(w.entry(`receipt:${r.id}`)).toEqual([{ code: "1000", debit: 0, credit: 15750 }, { code: "1100", debit: 15750, credit: 0 }]);
    expect(w.app.db.get<{ narration: string }>("SELECT narration FROM journal_entries WHERE post_key = ?", [`receipt:${r.id}`])!.narration)
      .toBe(`Refund ${r.number} to Gulf Fleet LLC (${inv.number} cancelled)`);
    // The card payment went to card clearing, the refund came out of cash.
    expect(w.net("1000")).toBe(-15750);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
    expect(res.body.document.cancelledBy).toEqual({ creditNote: "CN-00001" });
  });

  it("part refund leaves the rest as credit", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 1)]);
    await w.pay(15750);
    expect((await w.cancel(inv.id, refundOf(10000))).status).toBe(200);
    expect((await w.balance()).creditFils).toBe(5750);
  });

  it("refund cap after an earlier credit note", async () => {
    const w = await world();
    const inv = await w.invoice([{ ...LABOUR, unitPriceFils: 19048 }]);
    expect(inv.totals.grossFils).toBe(20000);
    await w.pay(20000);
    const full = (await call(w.app, "GET", `/api/documents/${inv.id}`, w.owner)).body.document;
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Part back", lines: [{ lineId: full.lines[0].id, qty: 0.25 }] })).status).toBe(200);
    const credit = (await w.balance()).creditFils;
    expect((await call(w.app, "POST", "/api/receipts", w.owner, { customerId: w.customer.id, amountFils: -credit, method: "cash", documentId: inv.id })).status).toBe(200);
    const left = 20000 - credit;
    const over = await w.cancel(inv.id, refundOf(left + 1));
    expect([over.status, over.body.error]).toEqual([400, `You can refund up to AED ${(left / 100).toFixed(2)}`]);
    expect((await w.cancel(inv.id, refundOf(left))).status).toBe(200);
    expect((await w.balance()).balanceFils).toBe(0);
  });

  it("paid invoice needs a money choice; walk-in can't keep credit", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    await w.pay(inv.totals.grossFils);
    const none = await w.cancel(inv.id);
    expect([none.status, none.body.error]).toEqual([400, "Choose what happens to the AED 105.00 paid"]);
    const walk = await w.invoice([LABOUR], w.walkIn.id);
    await w.pay(walk.totals.grossFils, "cash", w.walkIn.id);
    const credit = await w.cancel(walk.id, { money: "credit" });
    expect([credit.status, credit.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund it or move it to a corrected invoice"]);
    const some = await w.cancel(walk.id, refundOf(walk.totals.grossFils - 100));
    expect([some.status, some.body.error]).toEqual([400, `A walk-in customer can't be left with credit: refund all AED ${(walk.totals.grossFils / 100).toFixed(2)}`]);
    expect((await w.cancel(walk.id, refundOf(walk.totals.grossFils))).status).toBe(200);
    // Nothing was saved by the refusals.
    expect((await call(w.app, "GET", `/api/documents/${inv.id}`, w.owner)).body.document.cancelled).toBeNull();
  });

  it("refund rules: missing refund, date, unpaid ignores money", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    await w.pay(inv.totals.grossFils);
    expect((await w.cancel(inv.id, { money: "refund" })).body.error).toBe("Enter the refund amount, method and date");
    const tomorrow = dubaiDate(new Date(Date.now() + 36 * 3_600_000).toISOString());
    expect((await w.cancel(inv.id, refundOf(100, "cash", tomorrow))).status).toBe(400);
    expect((await w.cancel(inv.id, refundOf(100, "cash", "2020-01-01"))).status).toBe(400);
    const unpaid = await w.invoice([LABOUR]);
    expect((await w.cancel(unpaid.id, { money: "credit" })).status).toBe(200);
  });

  it("cashier without payments.record can't refund", async () => {
    const w = await world();
    const adv = await addUser(w.app, w.owner, "advisor");
    w.app.db.run("UPDATE roles SET permissions = ? WHERE id = 'advisor'", [JSON.stringify({ areas: { customers: "view", invoices: "edit", payments: "view" }, rights: ["invoices.issue", "credit_notes.issue"] })]);
    const inv = await w.invoice([LABOUR]);
    await w.pay(inv.totals.grossFils);
    expect((await w.cancel(inv.id, refundOf(inv.totals.grossFils), adv)).status).toBe(403);
    expect((await call(w.app, "GET", `/api/documents/${inv.id}`, w.owner)).body.document.cancelled).toBeNull();
    expect((await w.cancel(inv.id, { money: "credit" }, adv)).status).toBe(200);
  });

  it("unticked parts stay sold", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 2)]);
    await w.pay(inv.totals.grossFils);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(8);
    const bad = await w.cancel(inv.id, { money: "credit", noReturnLineIds: ["nope"] });
    expect(bad.status).toBe(400);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note'")!.n).toBe(0);
    const res = await w.cancel(inv.id, { money: "credit", noReturnLineIds: [inv.lines[1].id] });
    expect(res.status).toBe(200);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(8);
  });

  it("cancel-check shows refundable, last method, walk-in and parts", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 2)]);
    await w.pay(5000, "cash");
    await w.pay(inv.totals.grossFils - 5000, "card");
    const check = (await call(w.app, "GET", `/api/documents/${inv.id}/cancel-check`, w.owner)).body;
    expect(check.creditNote).toMatchObject({ paidFils: inv.totals.grossFils, refundableFils: inv.totals.grossFils, lastMethod: "card", walkIn: false, invoiceDate: today() });
    expect(check.invoiceParts).toEqual([{ lineId: inv.lines[1].id, description: "Oil filter", qty: 2 }]);
    const walk = await w.invoice([LABOUR], w.walkIn.id);
    expect((await call(w.app, "GET", `/api/documents/${walk.id}/cancel-check`, w.owner)).body.creditNote).toMatchObject({ walkIn: true, lastMethod: null, refundableFils: 0 });
  });

  it("a refund that fails inside the save leaves nothing saved", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    await w.pay(inv.totals.grossFils);
    // Make the refund fail only once inside the transaction: a trigger refuses any negative receipt.
    w.app.db.run("CREATE TRIGGER no_refund BEFORE INSERT ON receipts WHEN NEW.amount_fils < 0 BEGIN SELECT RAISE(ABORT, 'refund failed'); END");
    const res = await w.cancel(inv.id, refundOf(inv.totals.grossFils));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await call(w.app, "GET", `/api/documents/${inv.id}`, w.owner)).body.document.cancelled).toBeNull();
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note'")!.n).toBe(0);
    w.app.db.run("DROP TRIGGER no_refund");
    expect((await w.cancel(inv.id, refundOf(inv.totals.grossFils))).status).toBe(200);
  });

  it("a linked PC asks for a receipt number only when a refund is recorded", async () => {
    const kinds: string[] = [];
    let seq = 0;
    const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
    const owner = await setUp(app);
    const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
    const make = async () => {
      const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LABOUR] })).body.document;
      const inv = (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
      await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: inv.totals.grossFils, method: "cash" });
      return inv;
    };
    try {
      const a = await make();
      const before = kinds.length;
      expect((await call(app, "POST", `/api/documents/${a.id}/cancel`, owner, { remark: "x", money: "refund" })).status).toBe(400);
      expect((await call(app, "POST", `/api/documents/${a.id}/cancel`, owner, { remark: "x" })).status).toBe(400);
      expect(kinds.length).toBe(before);
      expect((await call(app, "POST", `/api/documents/${a.id}/cancel`, owner, { remark: "x", money: "credit" })).status).toBe(200);
      expect(kinds.slice(before)).toEqual(["credit_note"]);
      const b = await make();
      const mid = kinds.length;
      expect((await call(app, "POST", `/api/documents/${b.id}/cancel`, owner, { remark: "x", ...refundOf(b.totals.grossFils) })).status).toBe(200);
      expect(kinds.slice(mid)).toEqual(["credit_note", "receipt"]);
    } finally {
      await app.close();
    }
  });

  it("opening balance still owed: the refund cap is the credit left after it", async () => {
    const kinds: string[] = [];
    let seq = 0;
    const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
    const owner = await setUp(app);
    try {
      const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed", openingBalanceFils: 10000, openingBalanceDate: "2020-01-01" })).body.customer;
      const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [{ ...LABOUR, unitPriceFils: 15000 }] })).body.document;
      const inv = (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
      expect(inv.totals.grossFils).toBe(15750);
      expect((await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 15750, method: "cash", allocations: [{ documentId: inv.id, amountFils: 15750 }] })).status).toBe(200);
      const check = (await call(app, "GET", `/api/documents/${inv.id}/cancel-check`, owner)).body;
      expect(check.creditNote).toMatchObject({ paidFils: 15750, refundableFils: 5750 });
      const before = kinds.length;
      const over = await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "x", ...refundOf(15750) });
      expect([over.status, over.body.error]).toEqual([400, "You can refund up to AED 57.50"]);
      expect(kinds.length).toBe(before);
      expect((await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "x", ...refundOf(5750) })).status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
