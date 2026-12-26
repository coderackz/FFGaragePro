import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp } from "./helpers";

const today = () => dubaiDate(new Date().toISOString());
const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };

async function world() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: today() });
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true })).body.customer;
  const invoice = async () => {
    const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LABOUR] })).body.document;
    return (await call(app, "POST", `/api/documents/${d.id}/issue`, owner)).body.document;
  };
  const entryFor = (postKey: string) => app.db.get<{ id: string; narration: string }>("SELECT id, narration FROM journal_entries WHERE post_key = ?", [postKey])!;
  const view = async (id: string) => (await call(app, "GET", `/api/books/journals/${id}`, owner)).body.entry;
  return { app, owner, customer, invoice, entryFor, view };
}

describe("journal tidy-up", () => {
  it("credit note entry lists debits first and names its invoice", async () => {
    const w = await world();
    const inv = await w.invoice();
    const cn = (await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Returned", lines: [{ lineId: inv.lines[0].id, qty: 1 }], returnToStock: false })).body.document;
    postPending(w.app.db);
    const e = await w.view(w.entryFor(`credit_note:${cn.id}`).id);
    expect(e.narration).toBe(`Credit note ${cn.number} for ${inv.number}`);
    expect(e.lines.map((l: { code: string; debitFils: number }) => `${l.debitFils > 0 ? "Dr" : "Cr"} ${l.code}`)).toEqual(["Dr 4000", "Dr 2100", "Cr 1100"]);
    // Stored positions are untouched: the receivable credit is still first.
    const stored = w.app.db.all<{ code: string }>("SELECT a.code FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.position", [e.id]);
    expect(stored[0]?.code).toBe("1100");
  });

  it("a plain invoice keeps its narration; a re-issue names the invoice it replaces", async () => {
    const w = await world();
    const inv = await w.invoice();
    postPending(w.app.db);
    expect(w.entryFor(`invoice:${inv.id}`).narration).toBe(`Invoice ${inv.number}`);
    const res = await call(w.app, "POST", `/api/documents/${inv.id}/cancel`, w.owner, { remark: "Wrong prices", money: "reissue" });
    expect(res.status).toBe(200);
    const fixed = (await call(w.app, "POST", `/api/documents/${res.body.correctedId}/issue`, w.owner)).body.document;
    postPending(w.app.db);
    expect(w.entryFor(`invoice:${fixed.id}`).narration).toBe(`Invoice ${fixed.number} (re-issue of ${inv.number})`);
  });

  it("an entry posted before the change keeps its narration", async () => {
    const w = await world();
    const inv = await w.invoice();
    postPending(w.app.db);
    w.app.db.run("UPDATE journal_entries SET narration = 'Invoice OLD' WHERE post_key = ?", [`invoice:${inv.id}`]);
    postPending(w.app.db);
    expect(w.entryFor(`invoice:${inv.id}`).narration).toBe("Invoice OLD");
  });

  it("receipt and credit-transfer entries carry the customer to link", async () => {
    const w = await world();
    const rec = (await call(w.app, "POST", "/api/receipts", w.owner, { customerId: w.customer.id, amountFils: 1000, method: "cash" })).body.receipt;
    postPending(w.app.db);
    const e = await w.view(w.entryFor(`receipt:${rec.id}`).id);
    expect(e.customerId).toBe(w.customer.id);
    const inv = await w.invoice();
    const own = await w.view(w.entryFor(`invoice:${inv.id}`).id);
    expect(own.customerId).toBeNull();
  });

  it("a credit-transfer entry names the customer it went to and the invoice it was for", async () => {
    const w = await world();
    const inv = await w.invoice();
    expect((await call(w.app, "POST", "/api/receipts", w.owner, { customerId: w.customer.id, amountFils: 10500, method: "cash" })).status).toBe(200);
    const karim = (await call(w.app, "POST", "/api/customers", w.owner, { name: "Karim", phone: "050 7" })).body.customer;
    const draft = (await call(w.app, "POST", `/api/documents/${inv.id}/cancel`, w.owner, { remark: "Wrong customer", money: "reissue" })).body.correctedId as string;
    expect((await call(w.app, "PATCH", `/api/documents/${draft}`, w.owner, { customerId: karim.id })).status).toBe(200);
    const fixed = (await call(w.app, "POST", `/api/documents/${draft}/issue`, w.owner)).body.document;
    postPending(w.app.db);
    const id = w.app.db.get<{ id: string }>("SELECT id FROM journal_entries WHERE source_type = 'credit_transfer'")!.id;
    const e = await w.view(id);
    expect(e).toMatchObject({ customerId: karim.id, customerName: "Karim", linkedDocumentId: fixed.id, linkedDocumentNumber: fixed.number });
  });

  it("the ledger drill-down lists an entry's lines debit first", async () => {
    const w = await world();
    const RENT = "00000000-0000-4000-8000-0000000a6010";
    const bank = w.app.db.get<{ id: string }>("SELECT id FROM accounts WHERE code = '1010'")?.id ?? w.app.db.get<{ id: string }>("SELECT id FROM accounts WHERE code = '1000'")!.id;
    const l = (accountId: string, debitFils: number, creditFils: number) => ({ accountId, debitFils, creditFils });
    // Credit first, debit second, both on the rent account.
    const draft = (await call(w.app, "POST", "/api/books/drafts", w.owner, { date: today(), narration: "Rent", lines: [l(RENT, 0, 300), l(RENT, 800, 0), l(bank, 0, 500)] })).body.draft;
    expect((await call(w.app, "POST", `/api/books/drafts/${draft.id}/post`, w.owner)).status).toBe(200);
    const rows = (await call(w.app, "GET", `/api/books/ledger?accountId=${RENT}`, w.owner)).body.rows as { debitFils: number; creditFils: number }[];
    expect(rows.map((r) => [r.debitFils, r.creditFils])).toEqual([[800, 0], [0, 300]]);
  });
});
