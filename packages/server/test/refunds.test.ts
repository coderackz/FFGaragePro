import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { availableCreditFils, heldCreditFils } from "../src/ledger";
import { call, makeApp, setUp } from "./helpers";

const today = () => dubaiDate(new Date().toISOString());
const LINE = { kind: "labour", description: "Service", qty: 1, unitPriceFils: 1500, discountPct: 0 };

async function garage() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: today() })).status).toBe(200);
  const mk = async (name: string) => (await call(app, "POST", "/api/customers", owner, { name })).body.customer;
  const customer = await mk("Gulf Fleet LLC");
  const draft = async (customerId: string) => (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId, lines: [LINE] })).body.document;
  const receive = (body: Record<string, unknown>, customerId = customer.id) =>
    call(app, "POST", "/api/receipts", owner, { customerId, method: "cash", ...body });
  return { app, owner, customer, mk, draft, receive };
}

describe("refunds", () => {
  it("refund records reason and linked document", async () => {
    const { app, owner, customer, draft, receive } = await garage();
    await receive({ amountFils: 1575, method: "bank_transfer" });
    const inv = await draft(customer.id);
    const res = await receive({ amountFils: -1575, reason: "Changed mind", documentId: inv.id });
    expect(res.status).toBe(200);
    const got = (await call(app, "GET", `/api/receipts/${res.body.receipt.id}`, owner)).body.receipt;
    expect(got).toMatchObject({ reason: "Changed mind", documentId: inv.id, amountFils: -1575 });
  });

  it("held credit can't be refunded", async () => {
    const { app, customer, draft, receive } = await garage();
    await receive({ amountFils: 1500, method: "bank_transfer" });
    const old = await draft(customer.id);
    const held = await draft(customer.id);
    app.db.run("UPDATE documents SET held_fils = 1000, reissue_of = ? WHERE id = ?", [old.id, held.id]);
    const over = await receive({ amountFils: -600 });
    expect([over.status, over.body.error]).toEqual([400, "The refund is more than the customer's credit of AED 5.00"]);
    expect((await receive({ amountFils: -500 })).status).toBe(200);
  });

  it("held credit can't be used", async () => {
    const { app, owner, customer, draft, receive } = await garage();
    const rec = (await receive({ amountFils: 1500, method: "bank_transfer" })).body.receipt;
    const inv = await draft(customer.id);
    await call(app, "POST", `/api/documents/${inv.id}/issue`, owner);
    const old = await draft(customer.id);
    const held = await draft(customer.id);
    app.db.run("UPDATE documents SET held_fils = 1000, reissue_of = ? WHERE id = ?", [old.id, held.id]);
    const use = (amountFils: number) => call(app, "POST", `/api/receipts/${rec.id}/allocations`, owner, { allocations: [{ documentId: inv.id, amountFils }] });
    const over = await use(600);
    expect([over.status, over.body.error]).toEqual([400, "Only AED 5.00 of the customer's credit is left"]);
    expect((await use(500)).status).toBe(200);
  });

  it("held credit belongs to the old invoice's customer even if the draft is moved", async () => {
    const { app, customer, mk, draft, receive } = await garage();
    const other = await mk("Other Co");
    await receive({ amountFils: 1500 });
    await receive({ amountFils: 1500 }, other.id);
    const old = await draft(customer.id);
    const held = await draft(customer.id);
    app.db.run("UPDATE documents SET held_fils = 1000, reissue_of = ?, customer_id = ? WHERE id = ?", [old.id, other.id, held.id]);
    expect(heldCreditFils(app.db, customer.id)).toBe(1000);
    expect(availableCreditFils(app.db, customer.id)).toBe(500);
    expect(heldCreditFils(app.db, other.id)).toBe(0);
    expect(availableCreditFils(app.db, other.id)).toBe(1500);
    app.db.run("UPDATE documents SET cancelled_at = '2026-12-01T00:00:00.000Z' WHERE id = ?", [held.id]);
    expect(heldCreditFils(app.db, customer.id)).toBe(0);
  });

  it("customer output shows available and held credit", async () => {
    const { app, owner, customer, draft, receive } = await garage();
    await receive({ amountFils: 1500 });
    const old = await draft(customer.id);
    const held = await draft(customer.id);
    app.db.run("UPDATE documents SET held_fils = 1000, reissue_of = ? WHERE id = ?", [old.id, held.id]);
    const c = (await call(app, "GET", `/api/customers/${customer.id}`, owner)).body.customer;
    expect(c).toMatchObject({ creditFils: 1500, availableCreditFils: 500, heldCreditFils: 1000 });
  });

  it("refund narration names the linked document", async () => {
    const { app, owner, customer, receive } = await garage();
    const inv = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines: [LINE] })).body.document;
    await call(app, "POST", `/api/documents/${inv.id}/issue`, owner);
    await receive({ amountFils: 1575 });
    const full = (await call(app, "GET", `/api/documents/${inv.id}`, owner)).body.document;
    const cn = (await call(app, "POST", `/api/documents/${inv.id}/credit-notes`, owner, { reason: "Back", lines: [{ lineId: full.lines[0].id, qty: 1 }] })).body.document;
    const linked = (await receive({ amountFils: -1575, documentId: cn.id })).body.receipt;
    const plain = (await receive({ amountFils: 100 })).body.receipt;
    const plainRefund = (await receive({ amountFils: -100 })).body.receipt;
    postPending(app.db);
    const narr = (id: string) => app.db.get<{ narration: string }>("SELECT narration FROM journal_entries WHERE post_key = ?", [`receipt:${id}`])!.narration;
    expect(narr(linked.id)).toBe(`Refund ${linked.number} to Gulf Fleet LLC (${cn.number})`);
    expect(narr(plainRefund.id)).toBe(`Refund ${plainRefund.number} to Gulf Fleet LLC`);
    expect(narr(plain.id)).toBe(`Receipt ${plain.number}`);
    app.db.run("UPDATE documents SET cancelled_at = '2026-12-01T00:00:00.000Z' WHERE id = ?", [inv.id]);
    await receive({ amountFils: 50 });
    const f2 = (await receive({ amountFils: -50, documentId: inv.id })).body.receipt;
    postPending(app.db);
    expect(narr(f2.id)).toBe(`Refund ${f2.number} to Gulf Fleet LLC (${inv.number} cancelled)`);
  });
});
