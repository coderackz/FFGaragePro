import { describe, expect, it } from "vitest";
import { addDays, dubaiDate, formatDay } from "@ffgp/shared";
import { call, createPart, makeApp, onHand, setUp } from "./helpers";

async function garage() {
  const app = await makeApp();
  const owner = await setUp(app);
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Fleet LLC", kind: "company", creditAllowed: true })).body.customer;
  const invoice = async (lines: Record<string, unknown>[]) => {
    const doc = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines })).body.document;
    return (await call(app, "POST", `/api/documents/${doc.id}/issue`, owner)).body.document;
  };
  const credit = (invId: string, body: Record<string, unknown>) => call(app, "POST", `/api/documents/${invId}/credit-notes`, owner, body);
  const doc = async (id: string) => (await call(app, "GET", `/api/documents/${id}`, owner)).body.document;
  const refund = (amountFils: number, documentId?: string) =>
    call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils, method: "cash", documentId });
  return { app, owner, customer, invoice, credit, doc, refund };
}
const partLine = (partId: string, description: string, qty = 2) => ({ kind: "part", description, qty, unitPriceFils: 5000, discountPct: 0, partId });

describe("credit note: parts left on the car", () => {
  it("a part left on the car stays sold", async () => {
    const { app, owner, invoice, credit, doc } = await garage();
    const part = await createPart(app, owner, {}, { qty: 10, unitCostFils: 2000 });
    const inv = await invoice([partLine(part.id, "Oil filter")]);
    expect(await onHand(app, owner, part.id)).toBe(8);
    const res = await credit(inv.id, { reason: "Cancelled", noReturnLineIds: [inv.lines[0].id] });
    expect(res.status).toBe(200);
    expect(await onHand(app, owner, part.id)).toBe(8);
    expect(res.body.document.lines[0].noReturn).toBe(true);
    expect((await doc(inv.id)).lines[0].noReturn).toBe(false);
    expect(app.db.get("SELECT no_return FROM document_lines WHERE document_id = ?", [res.body.document.id])).toEqual({ no_return: 1 });
    expect(app.db.get("SELECT COUNT(*) AS n FROM stock_movements WHERE document_id = ?", [res.body.document.id])).toEqual({ n: 0 });
  });

  it("other parts still go back", async () => {
    const { app, owner, invoice, credit } = await garage();
    const a = await createPart(app, owner, { partNo: "A-1" }, { qty: 10, unitCostFils: 2000 });
    const b = await createPart(app, owner, { partNo: "B-1", name: "Pads" }, { qty: 10, unitCostFils: 3000 });
    const inv = await invoice([partLine(a.id, "Oil filter"), partLine(b.id, "Pads")]);
    const res = await credit(inv.id, { reason: "Cancelled", noReturnLineIds: [inv.lines[0].id] });
    expect(res.status).toBe(200);
    expect(await onHand(app, owner, a.id)).toBe(8);
    expect(await onHand(app, owner, b.id)).toBe(10);
    expect(res.body.document.lines.map((l: { noReturn: boolean }) => l.noReturn)).toEqual([true, false]);
  });

  it("a kit left on the car keeps all its parts sold", async () => {
    const { app, owner, invoice, credit } = await garage();
    const filter = await createPart(app, owner, { partNo: "F-1" }, { qty: 10, unitCostFils: 2000 });
    const oil = await createPart(app, owner, { partNo: "O-1", name: "Oil" }, { qty: 20, unitCostFils: 1000 });
    const kit = (await call(app, "POST", "/api/parts", owner, { partNo: "KIT-1", name: "Service", stocked: false, sellPriceFils: 15000, isKit: true, components: [{ partId: filter.id, qty: 1 }, { partId: oil.id, qty: 4 }] })).body.part;
    const inv = await invoice([partLine(kit.id, "Service", 1)]);
    expect([await onHand(app, owner, filter.id), await onHand(app, owner, oil.id)]).toEqual([9, 16]);
    const res = await credit(inv.id, { reason: "Cancelled", noReturnLineIds: [inv.lines[0].id] });
    expect(res.status).toBe(200);
    expect(res.body.document.lines[0].noReturn).toBe(true);
    expect([await onHand(app, owner, filter.id), await onHand(app, owner, oil.id)]).toEqual([9, 16]);
  });

  it("a partly credited kept line leaves stock alone", async () => {
    const { app, owner, invoice, credit } = await garage();
    const part = await createPart(app, owner, {}, { qty: 10, unitCostFils: 2000 });
    const inv = await invoice([partLine(part.id, "Oil filter")]);
    const res = await credit(inv.id, { reason: "One kept", lines: [{ lineId: inv.lines[0].id, qty: 1 }], noReturnLineIds: [inv.lines[0].id] });
    expect(res.status).toBe(200);
    expect(await onHand(app, owner, part.id)).toBe(8);
  });

  it("a line that isn't on the invoice is refused", async () => {
    const { app, owner, invoice, credit } = await garage();
    const part = await createPart(app, owner, {}, { qty: 10, unitCostFils: 2000 });
    const inv = await invoice([partLine(part.id, "Oil filter")]);
    const res = await credit(inv.id, { reason: "Wrong job", noReturnLineIds: ["nope"] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(`That line isn't on ${inv.number}`);
  });
});

describe("refund on a credit note", () => {
  it("is capped by what the credit note left refundable", async () => {
    const { app, invoice, credit, doc, refund, customer, owner } = await garage();
    const inv = await invoice([{ kind: "labour", description: "Fitting", qty: 2, unitPriceFils: 5000, discountPct: 0 }]);
    await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 10500, method: "cash" });
    const cn = (await credit(inv.id, { reason: "Half", lines: [{ lineId: inv.lines[0].id, qty: 1 }] })).body.document;
    expect(cn.totals.grossFils).toBe(5250);
    expect(cn.refundableFils).toBe(5250);
    expect(cn.refunds).toEqual([]);
    expect((await refund(-5250, cn.id)).status).toBe(200);
    const after = await doc(cn.id);
    expect(after.refundableFils).toBe(0);
    expect(after.refunds).toHaveLength(1);
    expect(after.refunds[0]).toMatchObject({ amountFils: -5250, method: "cash" });
    const more = await refund(-100, cn.id);
    expect(more.status).toBe(400);
    expect(more.body.error).toBe(`Only AED 0.00 of ${cn.number} can be refunded`);
    expect(app.db.get("SELECT COUNT(*) AS n FROM receipts WHERE amount_fils = -100")).toEqual({ n: 0 });
  });

  it("can't be dated before the credit note", async () => {
    const { app, invoice, credit, refund, customer, owner } = await garage();
    const inv = await invoice([{ kind: "labour", description: "Fitting", qty: 1, unitPriceFils: 5000, discountPct: 0 }]);
    await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 5250, method: "cash" });
    const cn = (await credit(inv.id, { reason: "Goodwill" })).body.document;
    const day = dubaiDate(cn.issuedAt);
    const before = addDays(day, -1);
    const early = await call(app, "POST", "/api/receipts", owner, {
      customerId: customer.id, amountFils: -5250, method: "cash", documentId: cn.id, receivedAt: `${before}T08:00:00.000Z`,
    });
    expect([early.status, early.body.error]).toEqual([400, `A refund can't be dated before ${cn.number} (${formatDay(day)})`]);
    expect(app.db.get("SELECT COUNT(*) AS n FROM receipts WHERE amount_fils < 0")).toEqual({ n: 0 });
    // Dated the credit note's own day (today), it's fine.
    expect((await refund(-5250, cn.id)).status).toBe(200);
  });

  /** Paid by card, with a separate cash advance of 5000; cancelled with a cash refund in the same window. */
  async function cancelledWithRefund(refundFils: number) {
    const g = await garage();
    const { app, owner, customer, invoice } = g;
    const inv = await invoice([{ kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 }]);
    expect((await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 10500, method: "card", allocations: [{ documentId: inv.id, amountFils: 10500 }] })).status).toBe(200);
    expect((await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 5000, method: "cash", allocations: [] })).status).toBe(200);
    const res = await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, {
      remark: "Customer declined", money: "refund", refund: { amountFils: refundFils, method: "cash", date: dubaiDate(new Date().toISOString()) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const cnId = app.db.get<{ id: string }>("SELECT id FROM documents WHERE type = 'credit_note' AND source_id = ?", [inv.id])!.id;
    const refundNo = app.db.get<{ number: string }>("SELECT number FROM receipts WHERE amount_fils < 0")!.number;
    return { ...g, inv, cnId, refundNo };
  }

  it("counts the refund made when its invoice was cancelled, and lists it on both", async () => {
    const { app, inv, cnId, refundNo, doc, refund } = await cancelledWithRefund(10500);
    const cn = await doc(cnId);
    // The cancel refunded all of it: nothing more against the credit note (the advance stays the customer's credit).
    expect(cn.refundableFils).toBe(0);
    expect(cn.refunds).toEqual([expect.objectContaining({ number: refundNo, amountFils: -10500, method: "cash" })]);
    expect((await doc(inv.id)).refunds).toEqual([expect.objectContaining({ number: refundNo, amountFils: -10500, method: "cash" })]);
    const more = await refund(-5000, cnId);
    expect([more.status, more.body.error]).toEqual([400, `Only AED 0.00 of ${cn.number} can be refunded`]);
    expect(app.db.get("SELECT COUNT(*) AS n FROM receipts WHERE amount_fils < 0")).toEqual({ n: 1 });
  });

  it("a part refund at the cancel leaves only the rest of the credit note to refund", async () => {
    const { cnId, doc } = await cancelledWithRefund(4000);
    const cn = await doc(cnId);
    expect(cn.refundableFils).toBe(6500);
    expect(cn.refunds).toEqual([expect.objectContaining({ amountFils: -4000 })]);
  });

  it("refuses a bad documentId", async () => {
    const { app, invoice, refund, owner, customer } = await garage();
    const inv = await invoice([{ kind: "labour", description: "Fitting", qty: 1, unitPriceFils: 5000, discountPct: 0 }]);
    await call(app, "POST", "/api/receipts", owner, { customerId: customer.id, amountFils: 5250, method: "cash" });
    expect((await refund(-100, "3f2504e0-4f89-41d3-9a0c-0305e82c3301")).status).toBe(400);
    expect((await refund(100, inv.id)).status).toBe(400);
    const other = (await call(app, "POST", "/api/customers", owner, { name: "Other", kind: "individual" })).body.customer;
    const oinv = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: other.id, lines: [{ kind: "labour", description: "x", qty: 1, unitPriceFils: 5000, discountPct: 0 }] })).body.document;
    await call(app, "POST", `/api/documents/${oinv.id}/issue`, owner);
    expect((await refund(-100, oinv.id)).status).toBe(400);
    expect(app.db.get("SELECT COUNT(*) AS n FROM receipts WHERE amount_fils < 0")).toEqual({ n: 0 });
  });
});
