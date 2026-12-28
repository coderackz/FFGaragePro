import type { FastifyInstance } from "fastify";
import {
  allocateOldestFirst, allocationSchema, dubaiDate, formatAED, formatDay, formatNumberOf, prefixOf, receiptSchema, type ReceiptInput,
} from "@ffgp/shared";
import { audit } from "../audit";
import { checkNotLocked } from "../books/journals";
import { requireAction, sessionUser, type SessionUser } from "../auth";
import { newId, now, type Db } from "../db";
import { badRequest, notFound } from "../errors";
import { CREDIT_SOURCES, creditMovedFrom, creditSources } from "../credit-transfers";
import { recomputeInvoiceMoney } from "../invoice-money";
import { availableCreditFils, creditNoteRefundFils, customerBalance } from "../ledger";
import { reserveNumber, takeNumber, type NumberSource, type Reserved } from "../numbering";
import { listLimit, page } from "../paging";
import { getSettings } from "../settings";

interface ReceiptRow {
  id: string; number: string; customer_id: string; customer_name: string; amount_fils: number; method: string; reference: string | null;
  cheque_date: string | null; received_at: string; created_by_name: string | null; created_at: string;
  reason: string | null; document_id: string | null;
}
interface InvoiceRow { id: string; number: string; type: string; status: string; customer_id: string; owed: number; due_date: string | null; issued_at: string | null }

type Allocation = { documentId: string; amountFils: number };
const OPENING = "opening-balance";

const invoiceOf = (db: Db, id: string) =>
  db.get<InvoiceRow>(
    "SELECT id, number, type, status, customer_id, gross_fils - credited_fils - paid_fils AS owed, due_date, issued_at FROM documents WHERE id = ?",
    [id],
  );

/** A receipt with what it was put against and what's left of it (the customer's credit from it). */
export function receiptOut(db: Db, id: string) {
  const r = db.get<ReceiptRow>(
    `SELECT r.*, c.name AS customer_name, u.name AS created_by_name FROM receipts r JOIN customers c ON c.id = r.customer_id
     LEFT JOIN users u ON u.id = r.created_by WHERE r.id = ?`,
    [id],
  );
  if (!r) return null;
  const allocations = db.all<{ id: string; document_id: string; number: string; amount_fils: number; created_at: string }>(
    `SELECT a.id, a.document_id, d.number, a.amount_fils, a.created_at FROM receipt_allocations a JOIN documents d ON d.id = a.document_id
     WHERE a.receipt_id = ? ORDER BY a.created_at, a.rowid`,
    [id],
  );
  const allocated = allocations.reduce((s, a) => s + a.amount_fils, 0);
  return {
    id: r.id, number: r.number, customerId: r.customer_id, customerName: r.customer_name,
    amountFils: r.amount_fils, method: r.method,
    reference: r.reference, chequeDate: r.cheque_date, reason: r.reason, documentId: r.document_id,
    documentNumber: r.document_id ? numberOf(db, r.document_id) : null, receivedAt: r.received_at, createdBy: r.created_by_name,
    allocations: allocations.map((a) => ({ id: a.id, documentId: a.document_id, number: a.number, amountFils: a.amount_fils, createdAt: a.created_at })),
    allocatedFils: allocated,
    unallocatedFils: r.amount_fils > 0 ? r.amount_fils - allocated : 0,
  };
}

/**
 * What a payment is put against: given allocations are checked (each to this customer's issued invoices, never more
 * than an invoice owes, together never more than the payment); none given → oldest due first. A refund (negative
 * amount) is paid out of the customer's credit and goes against nothing. Throws a plain 400 on anything wrong.
 */
function planAllocations(db: Db, input: ReceiptInput): Allocation[] {
  if (input.documentId) checkRefundDocument(db, input);
  if (input.amountFils < 0) {
    if (input.allocations?.length) throw badRequest("A refund can't be put against invoices");
    const credit = availableCreditFils(db, input.customerId);
    if (-input.amountFils > credit) throw badRequest(`The refund is more than the customer's credit of ${formatAED(credit)}`);
    return [];
  }
  if (!input.allocations) {
    const open = db.all<{ id: string; due_date: string | null; issued_at: string; owed: number }>(
      `SELECT id, due_date, issued_at, gross_fils - credited_fils - paid_fils AS owed FROM documents
       WHERE customer_id = ? AND type = 'invoice' AND cancelled_at IS NULL AND status IN ('issued', 'part_paid')`,
      [input.customerId],
    );
    // An opening balance still owed is the oldest debt: what goes to it stays off the invoices (it has no invoice).
    const c = db.get<{ opening_balance_date: string | null }>("SELECT opening_balance_date FROM customers WHERE id = ?", [input.customerId]);
    const openingDue = customerBalance(db, input.customerId).openingDueFils;
    const items = open.map((d) => ({ id: d.id, dueDate: d.due_date ?? d.issued_at.slice(0, 10), issuedAt: d.issued_at, owedFils: d.owed }));
    if (openingDue > 0) items.push({ id: OPENING, dueDate: c?.opening_balance_date ?? "0000-00-00", issuedAt: "", owedFils: openingDue });
    return allocateOldestFirst(input.amountFils, items).filter((a) => a.documentId !== OPENING);
  }
  checkAllocations(db, input.customerId, input.allocations);
  if (input.allocations.reduce((s, a) => s + a.amountFils, 0) > input.amountFils) {
    throw badRequest("The amounts put against invoices add up to more than the payment");
  }
  return input.allocations;
}

/**
 * What a refund is for: one of this customer's invoices or credit notes (a credit note's refunds are capped), and never
 * dated before it. Payments carry no document.
 */
function checkRefundDocument(db: Db, input: ReceiptInput): void {
  if (input.amountFils > 0) throw badRequest("Only a refund can be linked to a document");
  const d = db.get<{ type: string; customer_id: string; number: string; doc_date: string | null; issued_at: string | null }>(
    "SELECT type, customer_id, number, doc_date, issued_at FROM documents WHERE id = ?", [input.documentId!],
  );
  if (!d) throw badRequest("That document doesn't exist");
  if (d.type !== "invoice" && d.type !== "credit_note") throw badRequest("A refund is for an invoice or a credit note");
  if (d.customer_id !== input.customerId) throw badRequest(`${d.number} is another customer's`);
  const docDay = d.doc_date ?? (d.issued_at ? dubaiDate(d.issued_at) : null);
  if (docDay && dubaiDate(input.receivedAt ?? new Date().toISOString()) < docDay) {
    throw badRequest(`A refund can't be dated before ${d.number} (${formatDay(docDay)})`);
  }
  if (d.type === "credit_note") {
    const cn = creditNoteRefundFils(db, input.documentId!);
    if (!cn) throw badRequest(`${d.number} hasn't been issued`);
    if (-input.amountFils > cn.refundableFils) throw badRequest(`Only ${formatAED(cn.refundableFils)} of ${cn.number} can be refunded`);
  }
}

/**
 * Each positive allocation: to one of this customer's issued invoices, at most what it still owes. With `movedCredit`
 * (more of an existing receipt put against invoices), also to invoices of a customer this one's credit was moved to:
 * their money is still on this customer's receipts.
 */
function checkAllocations(db: Db, customerId: string, allocations: Allocation[], o: { movedCredit?: boolean } = {}): void {
  const perInvoice = new Map<string, number>();
  for (const a of allocations) perInvoice.set(a.documentId, (perInvoice.get(a.documentId) ?? 0) + a.amountFils);
  for (const [documentId, amount] of perInvoice) {
    if (amount <= 0) continue;
    const inv = invoiceOf(db, documentId);
    if (!inv || inv.type !== "invoice") throw badRequest("That isn't an invoice");
    if (inv.customer_id !== customerId && !(o.movedCredit && creditMovedFrom(db, customerId, inv.customer_id))) {
      throw badRequest(`${inv.number} is another customer's invoice`);
    }
    if (inv.status === "draft") throw badRequest(`${inv.number} hasn't been issued`);
    if (amount > inv.owed) throw badRequest(`${inv.number} only owes ${formatAED(Math.max(inv.owed, 0))}`);
  }
}

function insertAllocations(db: Db, receiptId: string, allocations: Allocation[], userId: string): void {
  const t = now();
  for (const a of allocations) {
    db.run("INSERT INTO receipt_allocations (id, receipt_id, document_id, amount_fils, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      newId(), receiptId, a.documentId, a.amountFils, userId, t,
    ]);
  }
  for (const id of new Set(allocations.map((a) => a.documentId))) recomputeInvoiceMoney(db, id);
}

const numberOf = (db: Db, id: string) => db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [id])?.number ?? null;

/**
 * Records a payment or refund: plans what it goes against, takes its number, inserts it, allocates it and logs it.
 * Runs inside the caller's transaction (it nests safely in a bigger one, e.g. cancelling an invoice); the number
 * is reserved by the caller beforehand. A caller inside another transaction must do the locked-period and
 * future-date checks on `receivedAt` itself (the route does them before the transaction). Throws a plain 400 on anything wrong. Returns the receipt id.
 */
export function recordReceipt(db: Db, numbers: NumberSource | undefined, input: ReceiptInput, user: SessionUser, reserved: Reserved | null): string {
  const allocations = planAllocations(db, input);
  const { series, seq } = takeNumber(db, "receipt", reserved, numbers);
  const receiptId = newId();
  const t = now();
  const number = formatNumberOf("receipt", seq, series, prefixOf(getSettings(db), "receipt"));
  db.run(
    `INSERT INTO receipts (id, series, seq, number, customer_id, amount_fils, method, reference, cheque_date, received_at, created_by, created_at, reason, document_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [receiptId, series, seq, number, input.customerId, input.amountFils, input.method, input.reference, input.chequeDate ?? null,
      input.receivedAt ?? t, user.id, t, input.reason ?? null, input.documentId ?? null],
  );
  insertAllocations(db, receiptId, allocations, user.id);
  const customer = db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [input.customerId])!.name;
  audit(db, {
    action: "receipt.create", entity: "receipt", entityId: receiptId, userId: user.id,
    after: { receipt: number, customer, amountFils: input.amountFils, allocations: allocations.map((a) => ({ document: numberOf(db, a.documentId), amountFils: a.amountFils })) },
  });
  return receiptId;
}

/**
 * Puts up to `amountFils` of what's left on the customer's receipts (oldest first) against one of their issued
 * invoices, never more than it owes. Credit moved to them from another customer is still on that customer's receipts:
 * those are used after their own. The caller caps the amount at the customer's credit (a receipt's leftover may
 * already have paid the opening balance or been refunded). Call inside db.tx. Returns what was put against it.
 */
export function allocateFromLeftovers(db: Db, customerId: string, invoiceId: string, amountFils: number, userId: string): number {
  const inv = invoiceOf(db, invoiceId);
  if (!inv || inv.type !== "invoice" || inv.status === "draft" || inv.customer_id !== customerId) throw new Error("allocateFromLeftovers: not an issued invoice of this customer");
  let left = Math.min(amountFils, Math.max(inv.owed, 0));
  const receipts = db.all<{ id: string; number: string; leftover: number }>(
    `SELECT r.id, r.number, r.amount_fils - COALESCE((SELECT SUM(a.amount_fils) FROM receipt_allocations a WHERE a.receipt_id = r.id), 0) AS leftover
     FROM receipts r WHERE r.customer_id IN (${CREDIT_SOURCES}) AND r.amount_fils > 0
     ORDER BY r.customer_id <> ?, r.received_at, r.seq, r.rowid`,
    [customerId, customerId],
  );
  let put = 0;
  for (const r of receipts) {
    if (left <= 0) break;
    const take = Math.min(left, r.leftover);
    if (take <= 0) continue;
    insertAllocations(db, r.id, [{ documentId: invoiceId, amountFils: take }], userId);
    audit(db, { action: "receipt.allocate", entity: "receipt", entityId: r.id, userId, after: { receipt: r.number, allocations: [{ document: inv.number, amountFils: take }] } });
    left -= take;
    put += take;
  }
  return put;
}

/**
 * A corrected invoice just issued: the money held for it (held_fils) is put against it from the customer's receipts,
 * no more than it owes or than the customer still has as credit (some may have been used elsewhere, on another PC:
 * then the rest stays owed), and it holds nothing any more. Call inside db.tx, once it is issued (an issued invoice
 * holds nothing, so the customer's available credit includes its money). Returns what was put against it.
 */
export function settleHeldCredit(db: Db, invoiceId: string, user: SessionUser): number {
  const d = db.get<{ held_fils: number; customer_id: string; status: string }>("SELECT held_fils, customer_id, status FROM documents WHERE id = ?", [invoiceId]);
  if (!d || d.held_fils <= 0) return 0;
  if (d.status === "draft") throw new Error("settleHeldCredit: issue the invoice first");
  const amount = Math.min(d.held_fils, availableCreditFils(db, d.customer_id));
  const put = amount > 0 ? allocateFromLeftovers(db, d.customer_id, invoiceId, amount, user.id) : 0;
  db.run("UPDATE documents SET held_fils = 0 WHERE id = ?", [invoiceId]);
  return put;
}

export function receiptRoutes(app: FastifyInstance, db: Db, numbers?: NumberSource): void {
  /** `creditFor`: the receipts a customer's credit is on (their own, and those of customers who moved credit to them). */
  app.get<{ Querystring: { customerId?: string; creditFor?: string; q?: string; from?: string; to?: string; limit?: string } }>("/api/receipts", async (req) => {
    sessionUser(db, req);
    const q = req.query.q?.trim() || null;
    const limit = listLimit(req.query.limit);
    const day = "date(r.received_at, '+4 hours')";
    const matching = `FROM receipts r JOIN customers c ON c.id = r.customer_id
       WHERE (:customer IS NULL OR r.customer_id = :customer) AND (:credit IS NULL OR r.customer_id IN (${creditSources(":credit")}))
         AND (:q IS NULL OR r.number LIKE :like OR c.name LIKE :like OR r.reference LIKE :like)
         AND (:from IS NULL OR ${day} >= :from) AND (:to IS NULL OR ${day} <= :to)`;
    const match = { customer: req.query.customerId ?? null, credit: req.query.creditFor ?? null, q, like: `%${q ?? ""}%`,
      from: req.query.from || null, to: req.query.to || null };
    const { rows, more } = page(db.all<{ id: string }>(`SELECT r.id ${matching} ORDER BY r.received_at DESC, r.seq DESC LIMIT :limit`, { ...match, limit: limit + 1 }), limit);
    const total = db.get<{ count: number; amountFils: number }>(`SELECT COUNT(*) AS count, COALESCE(SUM(r.amount_fils), 0) AS amountFils ${matching}`, match)!;
    return { receipts: rows.map((r) => receiptOut(db, r.id)!), more, total: { ...total } };
  });

  app.get<{ Params: { id: string } }>("/api/receipts/:id", async (req) => {
    sessionUser(db, req);
    const r = receiptOut(db, req.params.id);
    if (!r) throw notFound("Receipt not found");
    return { receipt: r };
  });

  app.post("/api/receipts", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payments.record");
    const input = receiptSchema.parse(req.body);
    if (!db.get("SELECT 1 FROM customers WHERE id = ?", [input.customerId])) throw notFound("Customer not found");
    // A payment dated back into a locked period of the books is refused (the owner locks finished months).
    if (input.receivedAt) {
      if (Date.parse(input.receivedAt) > Date.now() + 120_000) throw badRequest("The payment date can't be in the future");
      checkNotLocked(db, dubaiDate(input.receivedAt));
    }
    // Everything that can refuse it runs before a number is taken (on a linked PC, from the cloud's series).
    planAllocations(db, input);
    const reserved = await reserveNumber(numbers, "receipt");
    const id = db.tx(() => recordReceipt(db, numbers, input, user, reserved));
    return { receipt: receiptOut(db, id) };
  });

  /** More of a receipt put against invoices (from what's left of it), or an earlier allocation undone (negative). */
  app.post<{ Params: { id: string } }>("/api/receipts/:id/allocations", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payments.record");
    const { allocations } = allocationSchema.parse(req.body);
    db.tx(() => {
      const r = receiptOut(db, req.params.id);
      if (!r) throw notFound("Receipt not found");
      if (r.amountFils < 0) throw badRequest("A refund can't be put against invoices");
      checkAllocations(db, r.customerId, allocations, { movedCredit: true });
      for (const [documentId, amount] of allocations.reduce((m, a) => m.set(a.documentId, (m.get(a.documentId) ?? 0) + a.amountFils), new Map<string, number>())) {
        if (amount >= 0) continue;
        const onIt = r.allocations.filter((a) => a.documentId === documentId).reduce((s, a) => s + a.amountFils, 0);
        if (-amount > onIt) throw badRequest(`Only ${formatAED(onIt)} of ${r.number} is on ${numberOf(db, documentId) ?? "that invoice"}`);
      }
      const added = allocations.reduce((s, a) => s + a.amountFils, 0);
      if (added > r.unallocatedFils) throw badRequest(`Only ${formatAED(r.unallocatedFils)} of ${r.number} is left to put against invoices`);
      // A receipt's leftover may already have paid the opening balance or been refunded: only real credit can be used,
      // the credit of the customer whose invoices it goes on (moved credit is the new customer's, not the receipt's).
      // Each customer's part counts on its own: money taken back off one customer's invoice isn't another's credit.
      const byCustomer = new Map<string, number>();
      for (const a of allocations) {
        const c = db.get<{ customer_id: string }>("SELECT customer_id FROM documents WHERE id = ?", [a.documentId])?.customer_id ?? r.customerId;
        byCustomer.set(c, (byCustomer.get(c) ?? 0) + a.amountFils);
      }
      for (const [customerId, amount] of byCustomer) {
        const credit = availableCreditFils(db, customerId);
        if (amount <= 0 || amount <= credit) continue;
        if (customerId === r.customerId) throw badRequest(`Only ${formatAED(credit)} of the customer's credit is left`);
        const name = db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [customerId])!.name;
        throw badRequest(`Only ${formatAED(credit)} of ${name}'s credit is left`);
      }
      insertAllocations(db, r.id, allocations, user.id);
      audit(db, {
        action: "receipt.allocate", entity: "receipt", entityId: r.id, userId: user.id,
        after: { receipt: r.number, allocations: allocations.map((a) => ({ document: numberOf(db, a.documentId), amountFils: a.amountFils })) },
      });
    });
    return { receipt: receiptOut(db, req.params.id) };
  });
}
