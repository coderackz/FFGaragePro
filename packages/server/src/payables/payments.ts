import { dubaiDate, formatAED, formatNumberOf, payableTargetSchema, prefixOf, supplierPaymentEditSchema, supplierPaymentSchema, type PayableTarget } from "@ffgp/shared";
import { audit } from "../audit";
import { z } from "zod";
import { checkNotLocked } from "../books/journals";
import { newId, now, type Db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { isReconciled } from "./money";
import { reserveNumber, takeNumber, type NumberSource } from "../numbering";
import { listLimit, page } from "../paging";
import { getSettings } from "../settings";
import { parseLines, type StoredLine } from "./bills";
import { supplierItems, supplierOpenItems } from "./ledger";

interface PaymentRow {
  id: string; number: string; supplier_id: string; supplier_name: string; amount_fils: number; method: string; paid_from_account_id: string;
  reference: string | null; cheque_no: string | null; cheque_date: string | null; paid_at: string; created_at: string; cleared_at: string | null;
  updated_at: string | null; revision: number; keep_advance: number;
}

const SELECT = `SELECT p.*, s.name AS supplier_name, (SELECT date FROM cheque_clearances c WHERE c.payment_id = p.id) AS cleared_at
  FROM supplier_payments p JOIN suppliers s ON s.id = p.supplier_id`;

export function paymentOut(db: Db, p: PaymentRow) {
  const allocations = db.all<{ id: string; target: string; target_id: string; amount_fils: number; number: string | null }>(
    `SELECT a.id, a.target, a.target_id, a.amount_fils,
       CASE a.target WHEN 'bill' THEN (SELECT supplier_invoice_no FROM supplier_bills WHERE id = a.target_id)
         WHEN 'goods_receipt' THEN COALESCE((SELECT supplier_invoice_no FROM goods_receipts WHERE id = a.target_id), 'Parts received')
         ELSE 'Opening balance' END AS number
     FROM supplier_allocations a WHERE a.payment_id = ? ORDER BY a.created_at, a.rowid`,
    [p.id],
  );
  const allocated = allocations.reduce((s, a) => s + a.amount_fils, 0);
  return {
    id: p.id, number: p.number, supplierId: p.supplier_id, supplierName: p.supplier_name, amountFils: p.amount_fils, method: p.method,
    paidFromAccountId: p.paid_from_account_id, reference: p.reference, chequeNo: p.cheque_no, chequeDate: p.cheque_date, paidAt: p.paid_at,
    clearedAt: p.cleared_at, createdAt: p.created_at, updatedAt: p.updated_at ?? p.created_at, revision: p.revision,
    allocations: allocations.map((a) => ({ allocationId: a.id, target: a.target as PayableTarget["target"], id: a.target_id, number: a.number ?? "", amountFils: a.amount_fils })),
    unallocatedFils: p.amount_fils - allocated,
  };
}
export type PaymentOut = ReturnType<typeof paymentOut>;

export function getPayment(db: Db, id: string): PaymentOut | null {
  const p = db.get<PaymentRow>(`${SELECT} WHERE p.id = ? AND p.deleted_at IS NULL`, [id]);
  return p ? paymentOut(db, p) : null;
}
export interface PaymentQuery { supplierId?: string; q?: string; from?: string; to?: string; limit?: string }
/** Payments not deleted, newest first: one supplier's or everyone's, searched by number, reference, cheque or supplier. */
export const listPayments = (db: Db, query: PaymentQuery | string = {}) => pagePayments(db, query).payments;

/** The same with whether there are more, and what everything that matches comes to. */
export function pagePayments(db: Db, query: PaymentQuery | string = {}) {
  const q: PaymentQuery = typeof query === "string" ? { supplierId: query } : query;
  const limit = listLimit(q.limit);
  const search = q.q?.trim() ? `%${q.q.trim().toLowerCase()}%` : null;
  const where = `WHERE p.deleted_at IS NULL AND (:s IS NULL OR p.supplier_id = :s) AND (:from IS NULL OR p.paid_at >= :from) AND (:to IS NULL OR p.paid_at <= :to)
       AND (:q IS NULL OR lower(p.number) LIKE :q OR lower(COALESCE(p.reference, '')) LIKE :q OR lower(COALESCE(p.cheque_no, '')) LIKE :q OR lower(s.name) LIKE :q)`;
  const match = { s: q.supplierId || null, from: q.from || null, to: q.to || null, q: search };
  const { rows, more } = page(db.all<PaymentRow>(`${SELECT} ${where} ORDER BY p.paid_at DESC, p.seq DESC LIMIT :limit`, { ...match, limit: limit + 1 }), limit);
  const total = db.get<{ count: number; amountFils: number }>(
    `SELECT COUNT(*) AS count, COALESCE(SUM(p.amount_fils), 0) AS amountFils FROM supplier_payments p JOIN suppliers s ON s.id = p.supplier_id ${where}`, match,
  )!;
  return { payments: rows.map((p) => paymentOut(db, p)), more, total: { ...total } };
}

/** Allocations checked against what each item still owes (this supplier's, not more than owed, not more than `left`). */
function checkAllocations(db: Db, supplierId: string, allocations: PayableTarget[], left: number, own: { target: string; id: string; amountFils: number }[] = []): void {
  const items = new Map(supplierItems(db, supplierId).map((i) => [`${i.target}:${i.id}`, { ...i }]));
  // What this payment already puts against an item is owed again when its allocations are replaced.
  for (const a of own) {
    const item = items.get(`${a.target}:${a.id}`);
    if (item) item.owedFils += a.amountFils;
  }
  const per = new Map<string, number>();
  for (const a of allocations) per.set(`${a.target}:${a.id}`, (per.get(`${a.target}:${a.id}`) ?? 0) + a.amountFils);
  for (const [key, amount] of per) {
    const item = items.get(key);
    if (!item) throw badRequest("That isn't one of this supplier's bills");
    if (amount > item.owedFils) throw badRequest(`${item.number} only owes ${formatAED(Math.max(item.owedFils, 0))}`);
  }
  if (allocations.reduce((s, a) => s + a.amountFils, 0) > left) throw badRequest("That's more than is left of the payment");
}

/** What's owed, oldest due first, up to `amount`. */
function oldestFirst(db: Db, supplierId: string, amount: number): PayableTarget[] {
  const out: PayableTarget[] = [];
  let left = amount;
  for (const i of supplierOpenItems(db, supplierId)) {
    if (left <= 0) break;
    const take = Math.min(left, i.owedFils);
    out.push({ target: i.target, id: i.id, amountFils: take });
    left -= take;
  }
  return out;
}

function insertAllocations(db: Db, paymentId: string, allocations: PayableTarget[], userId: string | null): void {
  const t = now();
  for (const a of allocations) {
    db.run("INSERT INTO supplier_allocations (id, payment_id, target, target_id, amount_fils, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      newId(), paymentId, a.target, a.id, a.amountFils, userId, t,
    ]);
  }
}

/** Pays a supplier: split across what's owed (given, or oldest due first); what's left is kept as an advance. */
export async function createPayment(db: Db, input: unknown, userId: string, numbers?: NumberSource): Promise<PaymentOut> {
  const p = supplierPaymentSchema.parse(input);
  if (!db.get("SELECT 1 FROM suppliers WHERE id = ?", [p.supplierId])) throw notFound("Supplier not found");
  const from = db.get<{ money_kind: string | null; active: number }>("SELECT money_kind, active FROM accounts WHERE id = ?", [p.paidFromAccountId]);
  if (!from?.money_kind || !from.active) throw badRequest("Pay from a bank or cash account");
  if (p.method === "cheque" && from.money_kind !== "bank") throw badRequest("A cheque is paid from a bank account");
  const paidAt = p.paidAt ?? dubaiDate(new Date().toISOString());
  checkNotLocked(db, paidAt);
  if (p.allocations) checkAllocations(db, p.supplierId, p.allocations, p.amountFils);
  const reserved = await reserveNumber(numbers, "supplier_payment");
  const id = db.tx(() => {
    const allocations = p.allocations ?? oldestFirst(db, p.supplierId, p.amountFils);
    const { series, seq } = takeNumber(db, "supplier_payment", reserved, numbers);
    const number = formatNumberOf("supplier_payment", seq, series, prefixOf(getSettings(db), "supplier_payment"));
    const paymentId = newId();
    db.run(
      `INSERT INTO supplier_payments (id, series, seq, number, supplier_id, amount_fils, method, paid_from_account_id, reference, cheque_no, cheque_date, paid_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [paymentId, series, seq, number, p.supplierId, p.amountFils, p.method, p.paidFromAccountId, p.reference, p.chequeNo, p.chequeDate, paidAt, userId, now()],
    );
    insertAllocations(db, paymentId, allocations, userId);
    return paymentId;
  });
  return getPayment(db, id)!;
}

const allocationInput = z.object({ allocations: z.array(payableTargetSchema).min(1).max(200) });

/** Puts what's left of a payment (an advance) against the supplier's bills. */
export function allocatePayment(db: Db, id: string, input: unknown, userId: string): PaymentOut {
  const { allocations } = allocationInput.parse(input);
  return db.tx(() => {
    const p = getPayment(db, id);
    if (!p) throw notFound("Payment not found");
    checkAllocations(db, p.supplierId, allocations, p.unallocatedFils);
    insertAllocations(db, id, allocations, userId);
    if (allocations.reduce((s, a) => s + a.amountFils, 0) === p.unallocatedFils) db.run("UPDATE supplier_payments SET keep_advance = 0 WHERE id = ? AND keep_advance = 1", [id]);
    return getPayment(db, id)!;
  });
}

const REFUSE_RECONCILED = "This is matched in bank reconciliation: unmatch it first";

/** A payment that can change: not deleted, not in a locked period, its cheque not cleared, not matched to a bank statement. */
function forChange(db: Db, id: string): PaymentOut {
  const p = getPayment(db, id);
  if (!p) throw notFound("Payment not found");
  checkNotLocked(db, p.paidAt);
  if (p.clearedAt) throw conflict("This cheque has cleared: it can't be changed");
  if (isReconciled(db, "supplier_payment", id)) throw conflict(REFUSE_RECONCILED);
  return p;
}
const snapshot = (p: PaymentOut) => ({ amountFils: p.amountFils, method: p.method, paidFromAccountId: p.paidFromAccountId, reference: p.reference, chequeNo: p.chequeNo, chequeDate: p.chequeDate, paidAt: p.paidAt });

/** Changes a payment (not its supplier or allocations): the amount can't go below what's applied to bills. The books follow. */
export function updatePayment(db: Db, id: string, input: unknown, userId: string): PaymentOut {
  const was = forChange(db, id);
  const p = supplierPaymentEditSchema.parse(input);
  const from = db.get<{ money_kind: string | null; active: number }>("SELECT money_kind, active FROM accounts WHERE id = ?", [p.paidFromAccountId]);
  if (!from?.money_kind || !from.active) throw badRequest("Pay from a bank or cash account");
  if (p.method === "cheque" && from.money_kind !== "bank") throw badRequest("A cheque is paid from a bank account");
  const paidAt = p.paidAt ?? was.paidAt;
  checkNotLocked(db, paidAt);
  const allocated = was.amountFils - was.unallocatedFils;
  if (p.amountFils < allocated) throw conflict(`${formatAED(allocated)} of this payment is applied to bills: remove those first`);
  return db.tx(() => {
    db.run(
      `UPDATE supplier_payments SET amount_fils = ?, method = ?, paid_from_account_id = ?, reference = ?, cheque_no = ?, cheque_date = ?, paid_at = ?,
         revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
      [p.amountFils, p.method, p.paidFromAccountId, p.reference, p.chequeNo, p.chequeDate, paidAt, userId, now(), id],
    );
    const after = getPayment(db, id)!;
    audit(db, { action: "item.edit", entity: "supplier_payment", entityId: id, before: snapshot(was), after: snapshot(after), userId });
    return after;
  });
}

/** Deletes a payment: its allocations go (what it paid is owed again), it leaves the lists, and its entry is reversed. */
export function deletePayment(db: Db, id: string, userId: string): void {
  const was = forChange(db, id);
  db.tx(() => {
    db.run("DELETE FROM supplier_allocations WHERE payment_id = ?", [id]);
    db.run("UPDATE supplier_payments SET deleted_at = ?, deleted_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", [now(), userId, userId, now(), id]);
    audit(db, { action: "item.delete", entity: "supplier_payment", entityId: id, before: { number: was.number, ...snapshot(was), allocations: was.allocations }, after: null, userId });
  });
}

const replaceInput = z.object({ allocations: z.array(payableTargetSchema).max(200) });

/**
 * Replaces what a payment is put against. Taking some off leaves it as an advance that stays put (it isn't applied
 * to the next bill on its own) until it's all put to work again.
 */
export function setAllocations(db: Db, id: string, input: unknown, userId: string): PaymentOut {
  const { allocations } = replaceInput.parse(input);
  return db.tx(() => {
    const p = getPayment(db, id);
    if (!p) throw notFound("Payment not found");
    checkAllocations(db, p.supplierId, allocations, p.amountFils, p.allocations);
    const before = p.amountFils - p.unallocatedFils;
    const total = allocations.reduce((s, a) => s + a.amountFils, 0);
    db.run("DELETE FROM supplier_allocations WHERE payment_id = ?", [id]);
    insertAllocations(db, id, allocations, userId);
    const keep = total < before ? 1 : total === p.amountFils ? 0 : null;
    db.run("UPDATE supplier_payments SET keep_advance = COALESCE(?, keep_advance), updated_by = ?, updated_at = ? WHERE id = ?", [keep, userId, now(), id]);
    audit(db, { action: "item.edit", entity: "supplier_payment", entityId: id, before: { allocations: p.allocations }, after: { allocations }, userId });
    return getPayment(db, id)!;
  });
}

/**
 * Puts what's left of a supplier's payments (advances, oldest first) against what they're owed (oldest due first).
 * Run when a bill or a goods receipt arrives, and from the supplier page.
 */
export function applyAdvances(db: Db, supplierId: string, userId: string | null): number {
  return db.tx(() => {
    let applied = 0;
    const kept = new Set(db.all<{ id: string }>("SELECT id FROM supplier_payments WHERE supplier_id = ? AND keep_advance = 1", [supplierId]).map((r) => r.id));
    for (const p of listPayments(db, { supplierId }).filter((x) => x.unallocatedFils > 0 && !kept.has(x.id)).sort((a, b) => a.paidAt.localeCompare(b.paidAt))) {
      const allocations = oldestFirst(db, supplierId, p.unallocatedFils);
      if (!allocations.length) break;
      insertAllocations(db, p.id, allocations, userId);
      applied += allocations.reduce((s, a) => s + a.amountFils, 0);
    }
    return applied;
  });
}


export interface SupplierSettlement {
  /** Allocations cut back because a bill or a payment had more put against it than it has (two places, offline). */
  trimmed: { allocationId: string; paymentId: string; target: string; id: string; fils: number }[];
  /** Bills voided or deleted in one place while paid in another: open again. */
  revived: string[];
}

/**
 * The cloud's referee for one supplier after changes from two places: bill totals follow their lines; a bill voided
 * or deleted that a payment was put against elsewhere is open again; allocations over what a bill or a payment has
 * are cut back, newest first (what's cut stays on the payment as an advance). Changes are the caller's own.
 */
export function settleSupplier(db: Db, supplierId: string): SupplierSettlement {
  const t = now();
  for (const b of db.all<{ id: string; lines_json: string; net_fils: number; vat_fils: number; gross_fils: number }>(
    "SELECT id, lines_json, net_fils, vat_fils, gross_fils FROM supplier_bills WHERE supplier_id = ?", [supplierId])) {
    const lines = parseLines<StoredLine>(b.lines_json);
    if (!lines.length) continue;
    const net = lines.reduce((s, l) => s + l.netFils, 0);
    const vat = lines.reduce((s, l) => s + l.vatFils, 0);
    if (net !== b.net_fils || vat !== b.vat_fils || net + vat !== b.gross_fils) {
      db.run("UPDATE supplier_bills SET net_fils = ?, vat_fils = ?, gross_fils = ?, updated_at = ? WHERE id = ?", [net, vat, net + vat, t, b.id]);
    }
  }
  // A deleted payment's allocations go with it (one may have been added elsewhere before the delete was known).
  db.run(
    "DELETE FROM supplier_allocations WHERE payment_id IN (SELECT id FROM supplier_payments WHERE supplier_id = ? AND deleted_at IS NOT NULL)", [supplierId]);
  const revived = db.all<{ id: string }>(
    `SELECT b.id FROM supplier_bills b WHERE b.supplier_id = ? AND (b.status = 'cancelled' OR b.deleted_at IS NOT NULL)
       AND EXISTS (SELECT 1 FROM supplier_allocations a WHERE a.target = 'bill' AND a.target_id = b.id)`, [supplierId]).map((r) => r.id);
  for (const id of revived) {
    db.run(
      "UPDATE supplier_bills SET status = 'posted', cancel_reason = NULL, cancelled_at = NULL, deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ?", [t, id]);
  }
  const trimmed: SupplierSettlement["trimmed"] = [];
  const cut = (where: string, args: string[], limit: number) => {
    const rows = db.all<{ id: string; payment_id: string; target: string; target_id: string; amount_fils: number }>(
      `SELECT a.id, a.payment_id, a.target, a.target_id, a.amount_fils FROM supplier_allocations a WHERE ${where} ORDER BY a.created_at DESC, a.rowid DESC`, args);
    let excess = rows.reduce((s, r) => s + r.amount_fils, 0) - limit;
    for (const r of rows) {
      if (excess <= 0) break;
      const take = Math.min(excess, r.amount_fils);
      if (take === r.amount_fils) db.run("DELETE FROM supplier_allocations WHERE id = ?", [r.id]);
      else db.run("UPDATE supplier_allocations SET amount_fils = ? WHERE id = ?", [r.amount_fils - take, r.id]);
      trimmed.push({ allocationId: r.id, paymentId: r.payment_id, target: r.target, id: r.target_id, fils: take });
      excess -= take;
    }
  };
  for (const b of db.all<{ id: string; gross_fils: number }>(
    "SELECT id, gross_fils FROM supplier_bills WHERE supplier_id = ? AND status = 'posted' AND deleted_at IS NULL", [supplierId])) {
    cut("a.target = 'bill' AND a.target_id = ?", [b.id], b.gross_fils);
  }
  for (const p of db.all<{ id: string; amount_fils: number }>("SELECT id, amount_fils FROM supplier_payments WHERE supplier_id = ? AND deleted_at IS NULL", [supplierId])) {
    cut("a.payment_id = ?", [p.id], p.amount_fils);
  }
  return { trimmed, revived };
}
