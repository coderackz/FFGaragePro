import { addDays, AGING_BUCKETS, agingBucket, dubaiDate, type AgingBucket } from "@ffgp/shared";
import type { Db } from "./db";

/**
 * A customer's account: one set of rules for the balance on screen, the statement and the aging report, so they
 * always agree. Dates are Dubai calendar dates (YYYY-MM-DD); documents count from the day they were issued,
 * receipts from the day they were received.
 */

const today = () => dubaiDate(new Date().toISOString());
const D = (col: string) => `date(${col}, '+4 hours')`;

interface Customer { opening_balance_fils: number; opening_balance_date: string | null }

function customerRow(db: Db, customerId: string): Customer | undefined {
  return db.get<Customer>("SELECT opening_balance_fils, opening_balance_date FROM customers WHERE id = ?", [customerId]);
}

/** The opening balance counts from its date (no date: from the very start). */
const openingBy = (c: Customer, asOf: string) => (!c.opening_balance_date || c.opening_balance_date <= asOf ? c.opening_balance_fils : 0);

export interface Balance {
  /** What the customer owes (negative: in credit). */
  balanceFils: number;
  /** Owed past the due date: invoices, and an opening balance not yet paid. */
  overdueFils: number;
  /** Money the customer can use or have refunded: what's left once everything owed is covered. */
  creditFils: number;
  /** The part of the opening balance still owed (payments not put against an invoice pay it first). */
  openingDueFils: number;
}

interface OpenInvoice { id: string; due: string; owed: number }

/**
 * Each issued invoice's amount still owed as it stood on `asOf`: its total, less credit notes issued by then and
 * payments received by then (an allocation counts from its receipt's date; one from another customer's receipt, with
 * credit moved from them, from the day it was made: the money wasn't this customer's before).
 */
function invoicesAsOf(db: Db, customerId: string, asOf: string): OpenInvoice[] {
  return db.all<OpenInvoice>(
    `SELECT d.id, COALESCE(d.due_date, ${D("d.issued_at")}) AS due,
       d.gross_fils
       - COALESCE((SELECT SUM(c.gross_fils) FROM documents c WHERE c.source_id = d.id AND c.type = 'credit_note' AND c.status = 'issued' AND ${D("c.issued_at")} <= :asOf), 0)
       - COALESCE((SELECT SUM(a.amount_fils) FROM receipt_allocations a JOIN receipts r ON r.id = a.receipt_id
           WHERE a.document_id = d.id AND ${D("CASE WHEN r.customer_id = d.customer_id THEN r.received_at ELSE a.created_at END")} <= :asOf), 0)
       AS owed
     FROM documents d WHERE d.customer_id = :customer AND d.type = 'invoice' AND d.status <> 'draft' AND ${D("d.issued_at")} <= :asOf`,
    { customer: customerId, asOf },
  );
}

/** Where a customer's account stood on `asOf`, and each invoice's part in it. */
function accountAsOf(db: Db, customerId: string, asOf: string): Balance & { invoices: OpenInvoice[]; opening: Customer | undefined } {
  const c = customerRow(db, customerId);
  if (!c) return { balanceFils: 0, overdueFils: 0, creditFils: 0, openingDueFils: 0, invoices: [], opening: undefined };
  const sum = (sql: string) => db.get<{ v: number }>(sql, [customerId, asOf])!.v;
  const invoiced = sum(`SELECT COALESCE(SUM(gross_fils), 0) AS v FROM documents WHERE customer_id = ? AND type = 'invoice' AND status <> 'draft' AND ${D("issued_at")} <= ?`);
  const credited = sum(`SELECT COALESCE(SUM(gross_fils), 0) AS v FROM documents WHERE customer_id = ? AND type = 'credit_note' AND status = 'issued' AND ${D("issued_at")} <= ?`);
  // Received: payments less refunds, plus credit moved in from other customers, less credit moved out (from its day).
  const received = sum(`SELECT COALESCE(SUM(amount_fils), 0) AS v FROM receipts WHERE customer_id = ? AND ${D("received_at")} <= ?`)
    + sum(`SELECT COALESCE(SUM(amount_fils), 0) AS v FROM credit_transfers WHERE to_customer_id = ? AND ${D("created_at")} <= ?`)
    - sum(`SELECT COALESCE(SUM(amount_fils), 0) AS v FROM credit_transfers WHERE from_customer_id = ? AND ${D("created_at")} <= ?`);
  const opening = openingBy(c, asOf);
  const balance = opening + invoiced - credited - received;
  const invoices = invoicesAsOf(db, customerId, asOf);
  const owedOnInvoices = invoices.reduce((s, i) => s + Math.max(i.owed, 0), 0);
  // Money not on an invoice (and over-paid invoices) covers the oldest debt, the opening balance, first.
  const openingDue = Math.min(Math.max(balance - owedOnInvoices, 0), Math.max(opening, 0));
  const credit = Math.max(owedOnInvoices - balance, 0);
  const overdue = invoices.filter((i) => i.owed > 0 && i.due < asOf).reduce((s, i) => s + i.owed, 0)
    + (openingDue > 0 && (c.opening_balance_date ?? "") < asOf ? openingDue : 0);
  return { balanceFils: balance, overdueFils: overdue, creditFils: credit, openingDueFils: openingDue, invoices, opening: c };
}

export function customerBalance(db: Db, customerId: string, asOf: string = today()): Balance {
  const { balanceFils, overdueFils, creditFils, openingDueFils } = accountAsOf(db, customerId, asOf);
  return { balanceFils, overdueFils, creditFils, openingDueFils };
}

/**
 * Money a customer's cancelled invoice left on an open corrected draft (it will pay that draft when issued). It still
 * belongs to the customer of the invoice it came from, even if the draft is later moved to someone else.
 */
export function heldCreditFils(db: Db, customerId: string): number {
  return db.get<{ v: number }>(
    `SELECT COALESCE(SUM(d.held_fils), 0) AS v FROM documents d JOIN documents o ON o.id = d.reissue_of
     WHERE o.customer_id = ? AND d.type = 'invoice' AND d.status = 'draft' AND d.reissue_of IS NOT NULL AND d.cancelled_at IS NULL`,
    [customerId],
  )!.v;
}

/** The open corrected drafts holding a customer's money (same rule as heldCreditFils), oldest first. */
export function heldDrafts(db: Db, customerId: string): { id: string; number: string; heldFils: number }[] {
  return db.all<{ id: string; number: string; heldFils: number }>(
    `SELECT d.id, d.number, d.held_fils AS heldFils FROM documents d JOIN documents o ON o.id = d.reissue_of
     WHERE o.customer_id = ? AND d.type = 'invoice' AND d.status = 'draft' AND d.cancelled_at IS NULL AND d.held_fils > 0
     ORDER BY d.created_at, d.rowid`,
    [customerId],
  );
}

/**
 * Money put against a customer's invoices beyond what they had: 0, unless two places used the same credit offline (the
 * cloud gives it back). As accountAsOf counts it: an invoice counts what was put against it (from any customer's
 * receipt, with credit moved to this one), up to what it owes; the customer has their payments less refunds, credit
 * moved in less credit moved out; what was used beyond that is neither owed on an invoice nor the opening balance.
 */
export function creditShortFils(db: Db, customerId: string): number {
  const asOf = today();
  const a = accountAsOf(db, customerId, asOf);
  if (!a.opening) return 0;
  const owedOnInvoices = a.invoices.reduce((s, i) => s + Math.max(i.owed, 0), 0);
  return Math.max(a.balanceFils - owedOnInvoices - Math.max(openingBy(a.opening, asOf), 0), 0);
}

/** Credit less what is held for a corrected draft; never below 0. */
export const availableOf = (creditFils: number, heldFils: number) => Math.max(creditFils - heldFils, 0);

/**
 * What the customer could use or have refunded once `invoiceId` is fully credited by a credit note for `leftFils`
 * (its paid money then comes off the invoice into the account, where the oldest debt, the opening balance, takes
 * it first): the same arithmetic as accountAsOf with the invoice owing nothing and the balance down by `leftFils`.
 */
export function availableCreditAfterCancelFils(db: Db, customerId: string, invoiceId: string, leftFils: number): number {
  const a = accountAsOf(db, customerId, today());
  const owedA = Math.max(a.invoices.find((i) => i.id === invoiceId)?.owed ?? 0, 0);
  const owedOnInvoices = a.invoices.reduce((s, i) => s + Math.max(i.owed, 0), 0) - owedA;
  return availableOf(Math.max(owedOnInvoices - (a.balanceFils - leftFils), 0), heldCreditFils(db, customerId));
}

/** What can be refunded or used now: the customer's credit less what is held for a corrected draft. */
export function availableCreditFils(db: Db, customerId: string): number {
  return availableOf(customerBalance(db, customerId).creditFils, heldCreditFils(db, customerId));
}

export interface RefundRow { id: string; number: string; amount_fils: number; method: string }

/**
 * The refunds made for an invoice once it was cancelled: linked to the invoice itself (the cancel window's refund, or
 * a cancelled corrected draft's held money refunded to a walk-in), at or after its cancel.
 */
export function invoiceCancelRefunds(db: Db, invoiceId: string): RefundRow[] {
  return db.all<RefundRow>(
    `SELECT r.id, r.number, r.amount_fils, r.method FROM receipts r JOIN documents d ON d.id = r.document_id
     WHERE d.id = ? AND d.type = 'invoice' AND d.cancelled_at IS NOT NULL AND r.amount_fils < 0 AND r.created_at >= d.cancelled_at
     ORDER BY r.received_at, r.seq`, [invoiceId],
  );
}

/**
 * The refunds against an issued credit note: those linked to it, and, for the one that cancelled its invoice (made at
 * the very moment of the cancel), the refunds linked to that invoice since (they come out of the same credited money).
 */
export function creditNoteRefundRows(db: Db, id: string): RefundRow[] {
  const own = db.all<RefundRow>("SELECT id, number, amount_fils, method FROM receipts WHERE document_id = ? AND amount_fils < 0 ORDER BY received_at, seq", [id]);
  const inv = db.get<{ id: string }>(
    `SELECT i.id FROM documents c JOIN documents i ON i.id = c.source_id
     WHERE c.id = ? AND c.type = 'credit_note' AND i.type = 'invoice' AND i.cancelled_at = c.created_at`, [id],
  );
  return inv ? [...invoiceCancelRefunds(db, inv.id), ...own] : own;
}

/**
 * What can still be refunded against an issued credit note: its gross less its refunds so far (creditNoteRefundRows),
 * never more than the customer's available credit. Null when `id` isn't an issued credit note.
 */
export function creditNoteRefundFils(db: Db, id: string): { customerId: string; number: string; refundableFils: number } | null {
  const cn = db.get<{ customer_id: string; number: string; gross_fils: number }>(
    "SELECT customer_id, number, gross_fils FROM documents WHERE id = ? AND type = 'credit_note' AND status = 'issued'", [id],
  );
  if (!cn) return null;
  const refunded = -creditNoteRefundRows(db, id).reduce((s, r) => s + r.amount_fils, 0);
  return {
    customerId: cn.customer_id, number: cn.number,
    refundableFils: Math.max(Math.min(cn.gross_fils - refunded, availableCreditFils(db, cn.customer_id)), 0),
  };
}

export interface LedgerRow {
  date: string;
  kind: "opening" | "invoice" | "credit_note" | "transfer" | "receipt";
  number: string;
  description: string;
  debitFils: number;
  creditFils: number;
  balanceFils: number;
}

export interface Statement {
  openingFils: number;
  rows: LedgerRow[];
  closingFils: number;
  /** Owed at the end date by how late, and the customer's credit then: buckets − credit = closing balance. */
  aging: Record<AgingBucket, number>;
  creditFils: number;
}

/** Statement of account for `from`..`to` (inclusive): balance brought forward, each entry with a running balance. */
export function customerLedger(db: Db, customerId: string, from: string, to: string): Statement {
  const c = customerRow(db, customerId);
  const openingFils = customerBalance(db, customerId, addDays(from, -1)).balanceFils;
  const entries: Omit<LedgerRow, "balanceFils">[] = [];
  if (c && c.opening_balance_fils && c.opening_balance_date && c.opening_balance_date >= from && c.opening_balance_date <= to) {
    const v = c.opening_balance_fils;
    entries.push({ date: c.opening_balance_date, kind: "opening", number: "", description: "Opening balance", debitFils: Math.max(v, 0), creditFils: Math.max(-v, 0) });
  }
  for (const d of db.all<{ day: string; type: string; number: string; gross_fils: number; due_date: string | null; source_number: string | null; reason: string | null }>(
    `SELECT ${D("d.issued_at")} AS day, d.type, d.number, d.gross_fils, d.due_date, s.number AS source_number, d.reason FROM documents d
     LEFT JOIN documents s ON s.id = d.source_id
     WHERE d.customer_id = ? AND ((d.type = 'invoice' AND d.status <> 'draft') OR (d.type = 'credit_note' AND d.status = 'issued'))
       AND ${D("d.issued_at")} BETWEEN ? AND ?`,
    [customerId, from, to],
  )) {
    if (d.type === "invoice") {
      entries.push({ date: d.day, kind: "invoice", number: d.number, description: d.due_date ? `Tax invoice, due ${d.due_date}` : "Tax invoice", debitFils: d.gross_fils, creditFils: 0 });
    } else {
      entries.push({ date: d.day, kind: "credit_note", number: d.number, description: `Credit note for ${d.source_number ?? "an invoice"}${d.reason ? ` — ${d.reason}` : ""}`, debitFils: 0, creditFils: d.gross_fils });
    }
  }
  for (const r of db.all<{ day: string; number: string; amount_fils: number; method: string; reference: string | null }>(
    `SELECT ${D("received_at")} AS day, number, amount_fils, method, reference FROM receipts WHERE customer_id = ? AND ${D("received_at")} BETWEEN ? AND ?`,
    [customerId, from, to],
  )) {
    const refund = r.amount_fils < 0;
    entries.push({
      date: r.day, kind: "receipt", number: r.number, description: `${refund ? "Refund" : "Payment"} (${r.method.replace("_", " ")}${r.reference ? `, ${r.reference}` : ""})`,
      debitFils: refund ? -r.amount_fils : 0, creditFils: refund ? 0 : r.amount_fils,
    });
  }
  // Credit moved between customers, dated the day it moved, numbered with the corrected invoice it paid.
  for (const t of db.all<{ day: string; number: string | null; amount_fils: number; incoming: number; other: string }>(
    `SELECT ${D("t.created_at")} AS day, d.number, t.amount_fils, t.to_customer_id = :customer AS incoming, o.name AS other
     FROM credit_transfers t LEFT JOIN documents d ON d.id = t.document_id
     JOIN customers o ON o.id = CASE WHEN t.to_customer_id = :customer THEN t.from_customer_id ELSE t.to_customer_id END
     WHERE (t.to_customer_id = :customer OR t.from_customer_id = :customer) AND ${D("t.created_at")} BETWEEN :from AND :to`,
    { customer: customerId, from, to },
  )) {
    entries.push(t.incoming
      ? { date: t.day, kind: "transfer", number: t.number ?? "", description: `Credit from ${t.other}`, debitFils: 0, creditFils: t.amount_fils }
      : { date: t.day, kind: "transfer", number: t.number ?? "", description: `Credit moved to ${t.other}`, debitFils: t.amount_fils, creditFils: 0 });
  }
  const order = { opening: 0, invoice: 1, credit_note: 2, transfer: 3, receipt: 4 } as const;
  entries.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind] || a.number.localeCompare(b.number));
  let running = openingFils;
  const rows = entries.map((e) => ({ ...e, balanceFils: (running += e.debitFils - e.creditFils) }));
  const aged = agingReport(db, to, customerId).customers[0];
  return { openingFils, rows, closingFils: customerBalance(db, customerId, to).balanceFils, aging: aged?.buckets ?? emptyBuckets(), creditFils: aged?.creditFils ?? 0 };
}

const emptyBuckets = () => Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0])) as Record<AgingBucket, number>;

export interface AgingRow { id: string; name: string; buckets: Record<AgingBucket, number>; totalFils: number; creditFils: number }

/**
 * Who owes what, by how late: each issued invoice's unpaid amount by days past its due date, and an opening
 * balance by days since its date. Unallocated receipts (credit) are listed beside it, not netted into a bucket.
 */
export function agingReport(db: Db, asOf: string = today(), onlyCustomer?: string): { customers: AgingRow[]; totals: Record<AgingBucket, number> } {
  const customers = db.all<{ id: string; name: string; opening_balance_fils: number; opening_balance_date: string | null }>(
    `SELECT id, name, opening_balance_fils, opening_balance_date FROM customers WHERE (? IS NULL OR id = ?) ORDER BY name COLLATE NOCASE`,
    [onlyCustomer ?? null, onlyCustomer ?? null],
  );
  const totals = emptyBuckets();
  const out: AgingRow[] = [];
  for (const c of customers) {
    const buckets = emptyBuckets();
    const account = accountAsOf(db, c.id, asOf);
    if (account.openingDueFils > 0) buckets[c.opening_balance_date ? agingBucket(c.opening_balance_date, asOf) : "current"] += account.openingDueFils;
    for (const inv of account.invoices) if (inv.owed > 0) buckets[agingBucket(inv.due, asOf)] += inv.owed;
    const creditFils = account.creditFils;
    const totalFils = AGING_BUCKETS.reduce((s, b) => s + buckets[b], 0);
    if (!totalFils && !creditFils && !onlyCustomer) continue;
    for (const b of AGING_BUCKETS) totals[b] += buckets[b];
    out.push({ id: c.id, name: c.name, buckets, totalFils, creditFils });
  }
  return { customers: out, totals };
}
