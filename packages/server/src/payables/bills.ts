import { addDays, billSaveSchema, billTotals, dubaiDate, formatAED, lineVat, SYSTEM_ACCOUNTS as A, type BillDisplayStatus, type BillVat } from "@ffgp/shared";
import { z } from "zod";
import { audit } from "../audit";
import { checkNotLocked } from "../books/journals";
import { newId, now, type Db } from "../db";
import { listLimit, page } from "../paging";
import { applyAdvances } from "./payments";
import { badRequest, conflict, notFound } from "../errors";

/** Accounts a bill line can't use: the ones the app keeps in step with documents, and the bill's own payable and VAT. */
export const NOT_ON_BILLS = new Set([A.receivables.id, A.payables.id, A.inventory.id, A.wip.id, A.vat_output.id, A.vat_input.id, A.opening_clearing.id]);

export interface StoredLine { accountId: string; description: string; netFils: number; vat: BillVat; vatFils: number }

interface BillRow {
  id: string; supplier_id: string; supplier_name: string; supplier_terms: number; supplier_invoice_no: string; bill_date: string; due_date: string | null;
  notes: string | null; net_fils: number; vat_fils: number; gross_fils: number; status: "draft" | "posted" | "cancelled"; cancel_reason: string | null;
  cancelled_at: string | null; created_at: string; updated_at: string; lines_json: string; revision: number; deleted_at: string | null;
}

const today = () => dubaiDate(new Date().toISOString());
export const parseLines = <T>(json: string): T[] => {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
};
/** What payments have put against a bill. */
export const billPaid = (db: Db, id: string) =>
  db.get<{ p: number | null }>("SELECT SUM(amount_fils) AS p FROM supplier_allocations WHERE target = 'bill' AND target_id = ?", [id])!.p ?? 0;

function displayStatus(b: BillRow, paid: number, due: string): BillDisplayStatus {
  if (b.status === "draft") return "draft";
  if (b.status === "cancelled") return "void";
  if (paid >= b.gross_fils) return "paid";
  if (paid > 0) return "partially_paid";
  return due < today() ? "overdue" : "open";
}

export function billOut(db: Db, b: BillRow) {
  const names = new Map(db.all<{ id: string; code: string; name: string }>("SELECT id, code, name FROM accounts").map((a) => [a.id, a]));
  const paid = billPaid(db, b.id);
  const dueDate = b.due_date ?? addDays(b.bill_date, b.supplier_terms);
  const attachmentCount = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM attachments WHERE owner_type = 'supplier_bill' AND owner_id = ?", [b.id])!.n;
  return {
    id: b.id, supplierId: b.supplier_id, supplierName: b.supplier_name, supplierInvoiceNo: b.supplier_invoice_no, billDate: b.bill_date, dueDate: b.due_date,
    effectiveDueDate: dueDate, notes: b.notes, netFils: b.net_fils, vatFils: b.vat_fils, grossFils: b.gross_fils, paidFils: paid,
    owedFils: b.status === "posted" ? b.gross_fils - paid : 0, status: b.status, displayStatus: displayStatus(b, paid, dueDate), cancelReason: b.cancel_reason,
    cancelledAt: b.cancelled_at, createdAt: b.created_at, updatedAt: b.updated_at, revision: b.revision, attachmentCount,
    lines: parseLines<StoredLine>(b.lines_json).map((l, i) => ({
      id: `${b.id}:${i}`, accountId: l.accountId, code: names.get(l.accountId)?.code ?? "", name: names.get(l.accountId)?.name ?? "", description: l.description,
      netFils: l.netFils, vat: l.vat, vatFils: l.vatFils,
    })),
  };
}
export type BillOut = ReturnType<typeof billOut>;

const SELECT = "SELECT b.*, s.name AS supplier_name, s.terms_days AS supplier_terms FROM supplier_bills b JOIN suppliers s ON s.id = b.supplier_id";
const row = (db: Db, id: string) => db.get<BillRow>(`${SELECT} WHERE b.id = ? AND b.deleted_at IS NULL`, [id]);

export function getBill(db: Db, id: string): BillOut | null {
  const b = row(db, id);
  return b ? billOut(db, b) : null;
}

export interface BillQuery { supplierId?: string; status?: string; q?: string; from?: string; to?: string; limit?: string }
/**
 * Bills not deleted, newest first; `status` is a display status (draft, open, overdue, partially_paid, paid, void) or all.
 * `total`: everything that matches, not only the rows sent; void ones don't count.
 */
export function listBills(db: Db, q: BillQuery) {
  const search = q.q?.trim() ? `%${q.q.trim().toLowerCase()}%` : null;
  const all = db.all<BillRow>(
    `${SELECT} WHERE b.deleted_at IS NULL AND (:s IS NULL OR b.supplier_id = :s) AND (:from IS NULL OR b.bill_date >= :from) AND (:to IS NULL OR b.bill_date <= :to)
       AND (:q IS NULL OR lower(b.supplier_invoice_no) LIKE :q OR lower(s.name) LIKE :q OR lower(COALESCE(b.notes, '')) LIKE :q)
     ORDER BY b.bill_date DESC, b.created_at DESC`,
    { s: q.supplierId || null, from: q.from || null, to: q.to || null, q: search },
  );
  const st = q.status && q.status !== "all" ? q.status : null;
  const paid = new Map(db.all<{ id: string; p: number }>("SELECT target_id AS id, SUM(amount_fils) AS p FROM supplier_allocations WHERE target = 'bill' GROUP BY target_id").map((r) => [r.id, r.p]));
  const paidOf = (b: BillRow) => paid.get(b.id) ?? 0;
  // The status is worked out, so it's chosen before the page is cut. Older screens asked by stored status.
  const bills = all.filter((b) => !st || (st === "posted" || st === "cancelled" ? b.status === st : displayStatus(b, paidOf(b), b.due_date ?? addDays(b.bill_date, b.supplier_terms)) === st));
  const counted = bills.filter((b) => b.status !== "cancelled");
  const { rows, more } = page(bills, listLimit(q.limit));
  return {
    bills: rows.map((b) => billOut(db, b)), more,
    total: {
      count: counted.length, amountFils: counted.reduce((s, b) => s + b.gross_fils, 0),
      balanceFils: counted.reduce((s, b) => s + (b.status === "posted" ? b.gross_fils - paidOf(b) : 0), 0),
    },
  };
}

/** This database's own copy of a bill's lines (supplier_bill_lines), from lines_json; after a save, and after sync. */
export function writeBillLines(db: Db, billId: string): void {
  const b = db.get<{ lines_json: string }>("SELECT lines_json FROM supplier_bills WHERE id = ?", [billId]);
  db.run("DELETE FROM supplier_bill_lines WHERE bill_id = ?", [billId]);
  if (!b) return;
  parseLines<StoredLine>(b.lines_json).forEach((l, i) => {
    db.run("INSERT INTO supplier_bill_lines (id, bill_id, position, account_id, description, net_fils, vat, vat_fils) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      `${billId}:${i}`, billId, i, l.accountId, l.description, l.netFils, l.vat, l.vatFils,
    ]);
  });
}

function checkLines(db: Db, lines: { accountId: string; description: string }[]): void {
  for (const l of lines) {
    const a = db.get<{ active: number }>("SELECT active FROM accounts WHERE id = ?", [l.accountId]);
    if (!a || !a.active) throw badRequest(`"${l.description}": choose an account in use`);
    if (NOT_ON_BILLS.has(l.accountId)) throw badRequest(`"${l.description}": that account is kept by the app; choose an expense or asset account`);
  }
}

const snapshot = (b: BillRow) => ({
  status: b.status, supplierId: b.supplier_id, supplierInvoiceNo: b.supplier_invoice_no, billDate: b.bill_date, dueDate: b.due_date, notes: b.notes,
  grossFils: b.gross_fils, lines: parseLines<StoredLine>(b.lines_json),
});

/**
 * Saves a bill from the editor: a new one (draft or open), or changes to one. An open bill stays open (it can't go
 * back to draft); a void one can't change. Locked dates are refused, old and new; an open bill can't come to less
 * than what's paid against it. The books follow by reverse-and-repost.
 */
export function saveBill(db: Db, input: unknown, userId: string, id?: string): BillOut {
  const b = billSaveSchema.parse(input);
  if (!db.get("SELECT 1 FROM suppliers WHERE id = ?", [b.supplierId])) throw notFound("Supplier not found");
  const was = id ? row(db, id) : undefined;
  if (id && !was) throw notFound("Bill not found");
  if (was?.status === "cancelled") throw conflict("A void bill can't be changed");
  if (was?.status === "posted" && b.status === "draft") throw badRequest("An open bill can't go back to being a draft");
  if (was && was.status !== "draft") checkNotLocked(db, was.bill_date);
  if (b.status === "posted") checkNotLocked(db, b.billDate);
  checkLines(db, b.lines);
  const totals = billTotals(b.lines);
  if (was) {
    const paid = billPaid(db, was.id);
    if (paid > totals.grossFils) throw conflict(`Payments of ${formatAED(paid)} are applied to this bill`);
    if (paid > 0 && was.supplier_id !== b.supplierId) throw conflict("Payments are applied to this bill: remove them before changing the supplier");
  }
  const lines: StoredLine[] = b.lines.map((l) => ({ accountId: l.accountId, description: l.description, netFils: l.netFils, vat: l.vat, vatFils: lineVat(l) }));
  const billId = id ?? newId();
  const t = now();
  db.tx(() => {
    if (was) {
      db.run(
        `UPDATE supplier_bills SET supplier_id = ?, supplier_invoice_no = ?, bill_date = ?, due_date = ?, notes = ?, net_fils = ?, vat_fils = ?, gross_fils = ?,
           status = ?, lines_json = ?, revision = revision + ?, updated_by = ?, updated_at = ? WHERE id = ?`,
        [b.supplierId, b.supplierInvoiceNo, b.billDate, b.dueDate, b.notes, totals.netFils, totals.vatFils, totals.grossFils, b.status, JSON.stringify(lines),
          was.status === "posted" ? 1 : 0, userId, t, billId],
      );
    } else {
      db.run(
        `INSERT INTO supplier_bills (id, supplier_id, supplier_invoice_no, bill_date, due_date, notes, net_fils, vat_fils, gross_fils, status, created_by, created_at, updated_at,
           lines_json, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [billId, b.supplierId, b.supplierInvoiceNo, b.billDate, b.dueDate, b.notes, totals.netFils, totals.vatFils, totals.grossFils, b.status, userId, t, t,
          JSON.stringify(lines), userId],
      );
    }
    writeBillLines(db, billId);
    audit(db, { action: was ? "item.edit" : "item.create", entity: "supplier_bill", entityId: billId, before: was ? snapshot(was) : null, after: snapshot(row(db, billId)!), userId });
  });
  // An advance already paid to this supplier goes against an open bill.
  if (b.status === "posted") applyAdvances(db, b.supplierId, userId);
  return getBill(db, billId)!;
}

/** Enters a supplier's bill (open unless sent as a draft). */
export const createBill = (db: Db, input: unknown, userId: string): BillOut => saveBill(db, input, userId);

function forChange(db: Db, id: string): BillRow {
  const b = row(db, id);
  if (!b) throw notFound("Bill not found");
  if (billPaid(db, id) > 0) throw conflict("Remove the payments first");
  if (b.status !== "draft") checkNotLocked(db, b.bill_date);
  return b;
}

/** Voids an open bill (only with nothing paid against it): it stays listed as Void and owes nothing; its entry is reversed. */
export function voidBill(db: Db, id: string, reason: string, userId: string): BillOut {
  const b = forChange(db, id);
  if (b.status === "cancelled") throw conflict("Already void");
  if (b.status === "draft") throw conflict("A draft isn't in the books: delete it instead");
  db.tx(() => {
    db.run("UPDATE supplier_bills SET status = 'cancelled', cancel_reason = ?, cancelled_at = ?, updated_by = ?, updated_at = ? WHERE id = ?", [
      reason.trim() || "Void", today(), userId, now(), id,
    ]);
    audit(db, { action: "item.void", entity: "supplier_bill", entityId: id, before: { status: b.status }, after: { status: "cancelled", reason }, userId });
  });
  return getBill(db, id)!;
}
/** Older PCs and screens call it cancel. */
export const cancelBill = voidBill;

/** Deletes a bill: a draft for good; an open or void one leaves the lists (kept, marked deleted, so it syncs and its entry is reversed). */
export function deleteBill(db: Db, id: string, userId: string): void {
  const b = forChange(db, id);
  db.tx(() => {
    if (b.status === "draft") {
      db.run("DELETE FROM supplier_bill_lines WHERE bill_id = ?", [id]);
      db.run("DELETE FROM attachments WHERE owner_type = 'supplier_bill' AND owner_id = ?", [id]);
      db.run("DELETE FROM supplier_bills WHERE id = ?", [id]);
    } else {
      db.run("UPDATE supplier_bills SET deleted_at = ?, deleted_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", [now(), userId, userId, now(), id]);
    }
    audit(db, { action: "item.delete", entity: "supplier_bill", entityId: id, before: snapshot(b), after: null, userId });
  });
}

/** A new draft like this bill: same supplier and lines, dated today. */
export function cloneBill(db: Db, id: string, userId: string): BillOut {
  const b = row(db, id);
  if (!b) throw notFound("Bill not found");
  return saveBill(db, {
    status: "draft", supplierId: b.supplier_id, supplierInvoiceNo: `${b.supplier_invoice_no} (copy)`.slice(0, 60), billDate: today(), dueDate: null, notes: b.notes,
    lines: parseLines<StoredLine>(b.lines_json).map((l) => ({ accountId: l.accountId, description: l.description, netFils: l.netFils, vat: l.vat })),
  }, userId);
}

export const bulkSchema = z.object({ action: z.enum(["delete", "void"]), ids: z.array(z.string().min(1)).min(1).max(200), reason: z.string().max(300).optional() });

/** Delete or void several bills, each on its own: what was done, and what wasn't with why. */
export function bulkBills(db: Db, input: unknown, userId: string) {
  const { action, ids, reason } = bulkSchema.parse(input);
  const done: string[] = [];
  const failed: { id: string; number: string; reason: string }[] = [];
  for (const id of ids) {
    try {
      if (action === "delete") deleteBill(db, id, userId);
      else voidBill(db, id, reason ?? "", userId);
      done.push(id);
    } catch (e) {
      const number = db.get<{ n: string }>("SELECT supplier_invoice_no AS n FROM supplier_bills WHERE id = ?", [id])?.n ?? id;
      failed.push({ id, number, reason: (e as Error).message });
    }
  }
  return { done, failed };
}
