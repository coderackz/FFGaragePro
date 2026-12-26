import { describe, expect, it } from "vitest";
import { dubaiDate } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { addUser, approveJob, call, createPart, makeApp, onHand, setUp } from "./helpers";

const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const part = (partId: string, qty: number) => ({ kind: "part", partId, description: "Oil filter", qty, unitPriceFils: 5000, discountPct: 0 });

/** A garage with an Owner, an Advisor, a customer and a part on the shelf; `invoice` makes and issues an invoice. */
async function world() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: dubaiDate(new Date().toISOString()) })).status).toBe(200);
  const advisor = await addUser(app, owner, "advisor");
  const customer = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true })).body.customer;
  const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 10, unitCostFils: 2000 });
  const invoice = async (lines: unknown[]) => {
    const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines })).body.document;
    return (await call(app, "POST", `/api/documents/${d.id}/issue`, owner, {})).body.document;
  };
  const get = async (id: string) => (await call(app, "GET", `/api/documents/${id}`, owner)).body.document;
  const cancel = (id: string, token = owner, remark = "Customer returned the car") => call(app, "POST", `/api/documents/${id}/cancel`, token, { remark });
  const check = async (id: string, token = owner) => (await call(app, "GET", `/api/documents/${id}/cancel-check`, token)).body;
  const pay = (amountFils: number) => call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils, method: "cash" });
  const balance = async () => (await call(app, "GET", `/api/customers/${customer.id}`, owner)).body.customer.balanceFils as number;
  const vat = async () => {
    postPending(app.db);
    const today = dubaiDate(new Date().toISOString());
    return (await call(app, "GET", `/api/vat/return?from=${today}&to=${today}`, owner)).body;
  };
  return { app, owner, advisor, customer, filter, invoice, get, cancel, check, pay, balance, vat };
}

describe("cancelling an issued invoice", () => {
  it("cancels an issued invoice with a full credit note", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 2)]);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(8);
    const before = await w.vat();
    expect(before.dueFils).toBe(inv.totals.vatFils);
    const res = await w.cancel(inv.id);
    expect(res.status).toBe(200);
    const doc = res.body.document;
    expect(doc.cancelled).toMatchObject({ remark: "Customer returned the car", byName: "Owner One" });
    expect(doc.cancelledBy).toEqual({ creditNote: "CN-00001" });
    expect(doc.creditNotes).toHaveLength(1);
    expect(doc.creditNotes[0]).toMatchObject({ number: "CN-00001", grossFils: inv.totals.grossFils });
    expect(doc).toMatchObject({ creditedFils: inv.totals.grossFils, owedFils: 0 });
    const cn = await w.get(doc.creditNotes[0].id);
    expect(cn).toMatchObject({ type: "credit_note", status: "issued", reason: "Customer returned the car", totals: { grossFils: inv.totals.grossFils, vatFils: inv.totals.vatFils } });
    // The parts went back on the shelf.
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
    // The invoice and its credit note cancel out in the VAT return.
    const after = await w.vat();
    expect(after.dueFils).toBe(0);
    const stored = w.app.db.get<{ cancelled_from: string }>("SELECT cancelled_from FROM documents WHERE id = ?", [inv.id])!;
    expect(stored.cancelled_from).toBe("issued");
    // A live invoice has no cancelledBy.
    expect((await w.invoice([LABOUR])).cancelledBy).toBeNull();
  });

  it("paid invoice leaves the customer in credit", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    const gross = inv.totals.grossFils;
    await w.pay(gross);
    expect((await w.get(inv.id)).status).toBe("paid");
    expect(await w.check(inv.id)).toMatchObject({ allowed: true, needs: "credit_notes.issue", creditNote: { creditFils: gross, paidFils: gross, leavesCreditFils: gross } });
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/cancel`, w.owner, { remark: "Customer returned the car", money: "credit" })).status).toBe(200);
    expect(await w.balance()).toBe(-gross);
    expect(w.app.db.get<{ cancelled_from: string }>("SELECT cancelled_from FROM documents WHERE id = ?", [inv.id])!.cancelled_from).toBe("paid");
  });

  it("part-credited invoice: the credit note covers what is left", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, part(w.filter.id, 2)]);
    const first = await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "One filter back", lines: [{ lineId: inv.lines[1].id, qty: 1 }] });
    expect(first.status).toBe(200);
    const credited = first.body.document.totals.grossFils;
    expect(await w.check(inv.id)).toMatchObject({ creditNote: { creditFils: inv.totals.grossFils - credited, paidFils: 0, leavesCreditFils: 0 } });
    const res = await w.cancel(inv.id);
    expect(res.status).toBe(200);
    expect(res.body.document.cancelledBy).toEqual({ creditNote: "CN-00002" });
    expect(res.body.document.creditNotes.map((c: { grossFils: number }) => c.grossFils)).toEqual([credited, inv.totals.grossFils - credited]);
    expect(res.body.document.creditedFils).toBe(inv.totals.grossFils);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
    expect(w.app.db.get<{ cancelled_from: string }>("SELECT cancelled_from FROM documents WHERE id = ?", [inv.id])!.cancelled_from).toBe("part_paid");
  });

  it("fully credited invoice cancels without a credit note", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Wrong car", returnToStock: false })).status).toBe(200);
    expect(await w.check(inv.id)).toMatchObject({ allowed: true, creditNote: { creditFils: 0, paidFils: 0, leavesCreditFils: 0 } });
    const res = await w.cancel(inv.id);
    expect(res.status).toBe(200);
    expect(res.body.document.cancelledBy).toBeNull();
    expect(res.body.document.cancelled).toMatchObject({ remark: "Customer returned the car" });
    expect(res.body.document.creditNotes).toHaveLength(1);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note'")!.n).toBe(1);
    // No number was taken for it.
    const next = await call(w.app, "POST", `/api/documents/${(await w.invoice([LABOUR])).id}/credit-notes`, w.owner, { reason: "Another", returnToStock: false });
    expect(next.body.document.number).toBe("CN-00002");
  });

  it("an Advisor without credit_notes.issue gets 403", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    expect(await w.check(inv.id, w.advisor)).toMatchObject({ allowed: false, needs: "credit_notes.issue" });
    const res = await w.cancel(inv.id, w.advisor);
    expect(res.status).toBe(403);
    expect((await w.get(inv.id)).cancelled).toBeNull();
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note'")!.n).toBe(0);
  });

  it("a cancelled invoice can't be cancelled again or credited", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR]);
    expect((await w.cancel(inv.id)).status).toBe(200);
    expect((await w.cancel(inv.id)).status).toBe(409);
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Again" })).status).toBe(409);
  });

  it("a free stocked part goes back on the shelf too", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, { ...part(w.filter.id, 2), unitPriceFils: 0 }]);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(8);
    const res = await w.cancel(inv.id);
    expect(res.status).toBe(200);
    expect(res.body.document.cancelledBy).toEqual({ creditNote: "CN-00001" });
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
  });

  it("part-credited invoice whose remaining lines are all free: stock comes back with a 0.00 credit note", async () => {
    const w = await world();
    const inv = await w.invoice([LABOUR, { ...part(w.filter.id, 3), unitPriceFils: 0 }]);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(7);
    const first = await call(w.app, "POST", `/api/documents/${inv.id}/credit-notes`, w.owner, { reason: "Labour refunded", lines: [{ lineId: inv.lines[0].id, qty: 1 }] });
    expect(first.status).toBe(200);
    expect(await w.check(inv.id)).toMatchObject({ creditNote: { creditFils: 0 } });
    const res = await w.cancel(inv.id);
    expect(res.status).toBe(200);
    expect(res.body.document.cancelledBy).toEqual({ creditNote: "CN-00002" });
    expect(res.body.document.creditNotes.map((c: { grossFils: number }) => c.grossFils)).toEqual([inv.totals.grossFils, 0]);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
  });

  it("an issued invoice from a job card: the job card stays invoiced, and billing again takes the part once more", async () => {
    const w = await world();
    const job = (await call(w.app, "POST", "/api/documents", w.owner, { type: "jobcard", customerId: w.customer.id, lines: [LABOUR, part(w.filter.id, 1)] })).body.document;
    await approveJob(w.app, w.owner, job.id);
    for (const s of ["start", "ready_for_qc", "qc_passed"]) expect((await call(w.app, "POST", `/api/documents/${job.id}/step`, w.owner, { step: s })).status).toBe(200);
    const inv = (await call(w.app, "POST", `/api/documents/${job.id}/convert`, w.owner, {})).body.document;
    expect((await call(w.app, "POST", `/api/documents/${inv.id}/issue`, w.owner, {})).status).toBe(200);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(9);
    // The window doesn't say the job card goes back.
    expect((await w.check(inv.id)).linked).toBe(`${job.number} stays invoiced`);
    expect((await w.cancel(inv.id)).status).toBe(200);
    const after = await w.get(job.id);
    expect(after.status).toBe("converted");
    // It still shows the invoice it was made into (now cancelled).
    expect(after.derived).toMatchObject({ id: inv.id });
    // The credit note put the part back, as a credit note does.
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(10);
    // The job card can't be invoiced again: it isn't Completed.
    expect((await call(w.app, "POST", `/api/documents/${job.id}/convert`, w.owner, {})).status).toBe(409);
    // Billing again with a new invoice takes the part again: one part on the car, counted once.
    await w.invoice([LABOUR, part(w.filter.id, 1)]);
    expect(await onHand(w.app, w.owner, w.filter.id)).toBe(9);
  });
});
