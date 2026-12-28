import { chequeClearSchema, chequeDepositSchema, dubaiDate, expenseSchema, formatNumberOf, lineVat, prefixOf, transferSchema, type ExpenseInput } from "@ffgp/shared";
import { z } from "zod";
import { audit } from "../audit";
import { checkNotLocked } from "../books/journals";
import { formatDay } from "../books/post";
import { newId, now, type Db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { reserveNumber, takeNumber, type NumberSource } from "../numbering";
import { listLimit, page } from "../paging";
import { getSettings } from "../settings";
import { NOT_ON_BILLS, parseLines, type StoredLine } from "./bills";

/** A bank, cash, card or cheques account in use (what money is paid from, moved between and reconciled). */
export function moneyAccount(db: Db, id: string, label = "That"): { id: string; name: string; money_kind: string } {
  const a = db.get<{ id: string; name: string; money_kind: string | null; active: number }>("SELECT id, name, money_kind, active FROM accounts WHERE id = ?", [id]);
  if (!a?.money_kind || !a.active) throw badRequest(`${label} isn't a bank or cash account in use`);
  return a as { id: string; name: string; money_kind: string };
}

/** Bank, cash, card and cheques accounts with their balance in the books. */
export const moneyAccounts = (db: Db) =>
  db.all<{ id: string; code: string; name: string; money_kind: string; balance: number }>(
    `SELECT a.id, a.code, a.name, a.money_kind, COALESCE((SELECT SUM(debit_fils - credit_fils) FROM journal_lines WHERE account_id = a.id), 0) AS balance
     FROM accounts a WHERE a.money_kind IS NOT NULL AND a.active = 1 ORDER BY a.code`,
  ).map((a) => ({ id: a.id, code: a.code, name: a.name, moneyKind: a.money_kind, balanceFils: a.balance }));

// ── Expenses paid on the spot ──────────────────────────────────────────────────────────────────────────────────────
interface ExpenseRow {
  id: string; number: string; date: string; account_id: string; account_name: string; description: string; net_fils: number; vat: string; vat_fils: number;
  gross_fils: number; paid_from_account_id: string; paid_from_name: string; payee: string | null; reference: string | null; has_photo: number; created_at: string;
  updated_at: string | null; revision: number; lines_json: string; attachments: number;
}
const EXPENSE_SELECT = `SELECT e.id, e.number, e.date, e.account_id, a.name AS account_name, e.description, e.net_fils, e.vat, e.vat_fils, e.gross_fils,
  e.paid_from_account_id, f.name AS paid_from_name, e.payee, e.reference, e.photo IS NOT NULL AS has_photo, e.created_at, e.updated_at, e.revision, e.lines_json,
  (SELECT COUNT(*) FROM attachments t WHERE t.owner_type = 'expense' AND t.owner_id = e.id) AS attachments
  FROM expenses e JOIN accounts a ON a.id = e.account_id JOIN accounts f ON f.id = e.paid_from_account_id`;
const expenseOut = (db: Db, e: ExpenseRow) => {
  const names = new Map(db.all<{ id: string; code: string; name: string }>("SELECT id, code, name FROM accounts").map((x) => [x.id, x]));
  return {
    id: e.id, number: e.number, date: e.date, accountId: e.account_id, accountName: e.account_name, description: e.description, netFils: e.net_fils, vat: e.vat,
    vatFils: e.vat_fils, grossFils: e.gross_fils, paidFromAccountId: e.paid_from_account_id, paidFromName: e.paid_from_name, payee: e.payee, reference: e.reference,
    hasPhoto: !!e.has_photo || e.attachments > 0, attachmentCount: e.attachments, createdAt: e.created_at, updatedAt: e.updated_at ?? e.created_at, revision: e.revision,
    lines: parseLines<StoredLine>(e.lines_json).map((l) => ({ ...l, code: names.get(l.accountId)?.code ?? "", name: names.get(l.accountId)?.name ?? "" })),
  };
};
export type ExpenseOut = ReturnType<typeof expenseOut>;
const expenseRow = (db: Db, id: string) => db.get<ExpenseRow>(`${EXPENSE_SELECT} WHERE e.id = ? AND e.deleted_at IS NULL`, [id]);
export const getExpense = (db: Db, id: string): ExpenseOut | null => {
  const e = expenseRow(db, id);
  return e ? expenseOut(db, e) : null;
};

export const listExpenses = (db: Db, q: { from?: string; to?: string; q?: string; limit?: string }) => {
  const limit = listLimit(q.limit);
  const search = q.q?.trim() ? `%${q.q.trim().toLowerCase()}%` : null;
  const where = `WHERE e.deleted_at IS NULL AND (:from IS NULL OR e.date >= :from) AND (:to IS NULL OR e.date <= :to)
       AND (:q IS NULL OR lower(e.number) LIKE :q OR lower(e.description) LIKE :q OR lower(COALESCE(e.payee, '')) LIKE :q OR lower(COALESCE(e.reference, '')) LIKE :q)`;
  const match = { from: q.from || null, to: q.to || null, q: search };
  const { rows, more } = page(db.all<ExpenseRow>(`${EXPENSE_SELECT} ${where} ORDER BY e.date DESC, e.seq DESC LIMIT :limit`, { ...match, limit: limit + 1 }), limit);
  const total = db.get<{ count: number; amountFils: number }>(`SELECT COUNT(*) AS count, COALESCE(SUM(e.gross_fils), 0) AS amountFils FROM expenses e ${where}`, match)!;
  return { expenses: rows.map((e) => expenseOut(db, e)), more, total: { ...total } };
};

/** The receipt photo: the expense's first image attachment (or, before attachments, its own photo). */
export function expensePhoto(db: Db, id: string): string | null {
  const e = db.get<{ photo: string | null }>("SELECT photo FROM expenses WHERE id = ?", [id]);
  if (!e) throw notFound("Expense not found");
  const a = db.get<{ mime: string; data_base64: string }>(
    "SELECT mime, data_base64 FROM attachments WHERE owner_type = 'expense' AND owner_id = ? AND mime LIKE 'image/%' ORDER BY created_at, id LIMIT 1", [id]);
  return a ? `data:${a.mime};base64,${a.data_base64}` : e.photo;
}

const REFUSE_RECONCILED = "This is matched in bank reconciliation: unmatch it first";

/** Checks an expense's lines and works out what it posts. From a bank line the total is fixed (`exactGrossFils`). */
function expenseLines(db: Db, x: ExpenseInput, exactGrossFils?: number) {
  for (const l of x.lines) {
    const a = db.get<{ active: number }>("SELECT active FROM accounts WHERE id = ?", [l.accountId]);
    if (!a?.active) throw badRequest(`"${l.description}": choose an account in use`);
    if (NOT_ON_BILLS.has(l.accountId)) throw badRequest(`"${l.description}": that account is kept by the app; choose an expense account`);
  }
  moneyAccount(db, x.paidFromAccountId, "Paid from");
  // From a bank line the total is fixed: VAT is what's left after the net (when no net gives it exactly at 5%).
  const lines: StoredLine[] = x.lines.map((l, i) => ({
    accountId: l.accountId, description: l.description, netFils: l.netFils, vat: l.vat,
    vatFils: i === 0 && x.lines.length === 1 && exactGrossFils !== undefined && l.vat === "standard" ? exactGrossFils - l.netFils : lineVat(l),
  }));
  const net = lines.reduce((s, l) => s + l.netFils, 0);
  const vat = lines.reduce((s, l) => s + l.vatFils, 0);
  return { lines, net, vat, gross: net + vat, first: lines[0]!, anyVat: lines.some((l) => l.vat === "standard") ? "standard" : "none" };
}

/** An expense paid there and then (fuel, petty cash): one line or several, with an optional photo of the receipt. */
export async function createExpense(db: Db, input: unknown, userId: string, numbers?: NumberSource, exactGrossFils?: number): Promise<ExpenseOut> {
  const x = expenseSchema.parse(input);
  checkNotLocked(db, x.date);
  const t = expenseLines(db, x, exactGrossFils);
  const reserved = await reserveNumber(numbers, "expense");
  const id = db.tx(() => {
    const { series, seq } = takeNumber(db, "expense", reserved, numbers);
    const number = formatNumberOf("expense", seq, series, prefixOf(getSettings(db), "expense"));
    const expenseId = newId();
    const at = now();
    db.run(
      `INSERT INTO expenses (id, series, seq, number, date, account_id, description, net_fils, vat, vat_fils, gross_fils, paid_from_account_id, payee, reference,
         created_by, created_at, updated_at, updated_by, lines_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [expenseId, series, seq, number, x.date, t.first.accountId, t.first.description, t.net, t.anyVat, t.vat, t.gross, x.paidFromAccountId, x.payee, x.reference,
        userId, at, at, userId, JSON.stringify(t.lines)],
    );
    if (x.photo) addPhoto(db, expenseId, x.photo, userId);
    audit(db, { action: "item.create", entity: "expense", entityId: expenseId, before: null, after: { number, date: x.date, grossFils: t.gross, lines: t.lines }, userId });
    return expenseId;
  });
  return getExpense(db, id)!;
}

function addPhoto(db: Db, expenseId: string, dataUrl: string, userId: string): void {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
  if (!m) return;
  db.run("INSERT INTO attachments (id, owner_type, owner_id, file_name, mime, data_base64, created_by, created_at) VALUES (?, 'expense', ?, ?, ?, ?, ?, ?)", [
    newId(), expenseId, m[1] === "image/png" ? "receipt.png" : "receipt.jpg", m[1]!, m[2]!, userId, now(),
  ]);
}

/** Whether any of an item's entries has a line matched to a bank statement line. */
export function isReconciled(db: Db, sourceType: string, sourceId: string): boolean {
  return !!db.get(
    `SELECT 1 FROM bank_lines b JOIN journal_lines l ON l.id = b.matched_line_id JOIN journal_entries e ON e.id = l.entry_id
     WHERE e.source_type = ? AND e.source_id = ? LIMIT 1`,
    [sourceType, sourceId],
  );
}

function expenseForChange(db: Db, id: string) {
  const e = db.get<{ id: string; number: string; date: string; gross_fils: number; lines_json: string; paid_from_account_id: string; payee: string | null; reference: string | null }>(
    "SELECT id, number, date, gross_fils, lines_json, paid_from_account_id, payee, reference FROM expenses WHERE id = ? AND deleted_at IS NULL", [id]);
  if (!e) throw notFound("Expense not found");
  checkNotLocked(db, e.date);
  if (isReconciled(db, "expense", id)) throw conflict(REFUSE_RECONCILED);
  return e;
}
const expenseSnapshot = (e: { date: string; gross_fils: number; lines_json: string; paid_from_account_id: string; payee: string | null; reference: string | null }) => ({
  date: e.date, grossFils: e.gross_fils, paidFromAccountId: e.paid_from_account_id, payee: e.payee, reference: e.reference, lines: parseLines<StoredLine>(e.lines_json),
});

/** Changes an expense (its number stays): the books follow by reverse-and-repost. */
export function updateExpense(db: Db, id: string, input: unknown, userId: string): ExpenseOut {
  const was = expenseForChange(db, id);
  const x = expenseSchema.parse(input);
  checkNotLocked(db, x.date);
  const t = expenseLines(db, x);
  db.tx(() => {
    db.run(
      `UPDATE expenses SET date = ?, account_id = ?, description = ?, net_fils = ?, vat = ?, vat_fils = ?, gross_fils = ?, paid_from_account_id = ?, payee = ?,
         reference = ?, lines_json = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
      [x.date, t.first.accountId, t.first.description, t.net, t.anyVat, t.vat, t.gross, x.paidFromAccountId, x.payee, x.reference, JSON.stringify(t.lines), userId, now(), id],
    );
    if (x.photo) addPhoto(db, id, x.photo, userId);
    audit(db, { action: "item.edit", entity: "expense", entityId: id, before: expenseSnapshot(was), after: { date: x.date, grossFils: t.gross, paidFromAccountId: x.paidFromAccountId, payee: x.payee, reference: x.reference, lines: t.lines }, userId });
  });
  return getExpense(db, id)!;
}

/** Deletes an expense: it leaves the lists (kept, marked deleted, so it syncs and its entry is reversed); a statement line it was entered from is free again. */
export function deleteExpense(db: Db, id: string, userId: string): void {
  const was = expenseForChange(db, id);
  db.tx(() => {
    db.run("UPDATE expenses SET deleted_at = ?, deleted_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", [now(), userId, userId, now(), id]);
    db.run("UPDATE bank_lines SET expense_id = NULL, updated_at = ? WHERE expense_id = ?", [now(), id]);
    audit(db, { action: "item.delete", entity: "expense", entityId: id, before: { number: was.number, ...expenseSnapshot(was) }, after: null, userId });
  });
}

/** A new expense like this one, dated today (a new number). */
export async function cloneExpense(db: Db, id: string, userId: string, numbers?: NumberSource): Promise<ExpenseOut> {
  const e = expenseRow(db, id);
  if (!e) throw notFound("Expense not found");
  return createExpense(db, {
    date: dubaiDate(new Date().toISOString()), paidFromAccountId: e.paid_from_account_id, payee: e.payee, reference: e.reference,
    lines: parseLines<StoredLine>(e.lines_json).map((l) => ({ accountId: l.accountId, description: l.description, netFils: l.netFils, vat: l.vat })),
  }, userId, numbers);
}

/** An expense's totals (and its first line, which older screens show) made to follow its lines: after changes from two places. */
export function retotalExpense(db: Db, id: string): boolean {
  const e = db.get<{ lines_json: string; net_fils: number; vat_fils: number; gross_fils: number; account_id: string; description: string; vat: string }>(
    "SELECT lines_json, net_fils, vat_fils, gross_fils, account_id, description, vat FROM expenses WHERE id = ?", [id]);
  const lines = e ? parseLines<StoredLine>(e.lines_json) : [];
  if (!e || !lines.length) return false;
  const net = lines.reduce((s, l) => s + l.netFils, 0);
  const vat = lines.reduce((s, l) => s + l.vatFils, 0);
  const anyVat = lines.some((l) => l.vat === "standard") ? "standard" : "none";
  const first = lines[0]!;
  if (net === e.net_fils && vat === e.vat_fils && net + vat === e.gross_fils && first.accountId === e.account_id && first.description === e.description && anyVat === e.vat) return false;
  db.run("UPDATE expenses SET net_fils = ?, vat_fils = ?, gross_fils = ?, account_id = ?, description = ?, vat = ?, updated_at = ? WHERE id = ?", [
    net, vat, net + vat, first.accountId, first.description, anyVat, now(), id,
  ]);
  return true;
}

/** Deletes several expenses, each on its own: what was done, and what wasn't with why. */
export function bulkExpenses(db: Db, input: unknown, userId: string) {
  const { ids } = z.object({ action: z.literal("delete"), ids: z.array(z.string().min(1)).min(1).max(200) }).parse(input);
  const done: string[] = [];
  const failed: { id: string; number: string; reason: string }[] = [];
  for (const id of ids) {
    try {
      deleteExpense(db, id, userId);
      done.push(id);
    } catch (e) {
      failed.push({ id, number: db.get<{ n: string }>("SELECT number AS n FROM expenses WHERE id = ?", [id])?.n ?? id, reason: (e as Error).message });
    }
  }
  return { done, failed };
}

// ── Transfers ──────────────────────────────────────────────────────────────────────────────────────────────────────
export function createTransfer(db: Db, input: unknown, userId: string) {
  const t = transferSchema.parse(input);
  moneyAccount(db, t.fromAccountId, "From");
  moneyAccount(db, t.toAccountId, "To");
  checkNotLocked(db, t.date);
  const id = newId();
  db.run("INSERT INTO money_transfers (id, date, from_account_id, to_account_id, amount_fils, reference, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    id, t.date, t.fromAccountId, t.toAccountId, t.amountFils, t.reference, userId, now(),
  ]);
  return { id, ...t };
}

// ── Cheques ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Customers' cheques received and not yet deposited (post-dated ones show their date). */
export const chequesInHand = (db: Db) =>
  db.all<{ id: string; number: string; customer: string; amount_fils: number; cheque_date: string | null; reference: string | null; received_at: string }>(
    `SELECT r.id, r.number, c.name AS customer, r.amount_fils, r.cheque_date, r.reference, r.received_at FROM receipts r JOIN customers c ON c.id = r.customer_id
     WHERE r.method = 'cheque' AND r.amount_fils > 0 AND NOT EXISTS (SELECT 1 FROM cheque_deposits d WHERE d.receipt_id = r.id) ORDER BY COALESCE(r.cheque_date, r.received_at)`,
  ).map((r) => ({ receiptId: r.id, number: r.number, customerName: r.customer, amountFils: r.amount_fils, chequeDate: r.cheque_date, reference: r.reference, receivedAt: r.received_at }));

export function depositCheques(db: Db, input: unknown, userId: string) {
  const d = chequeDepositSchema.parse(input);
  const bank = moneyAccount(db, d.bankAccountId, "Deposit to");
  if (bank.money_kind !== "bank") throw badRequest("Deposit cheques into a bank account");
  checkNotLocked(db, d.date);
  const batchId = newId();
  return db.tx(() =>
    d.receiptIds.map((receiptId) => {
      const r = db.get<{ number: string; method: string; amount_fils: number; cheque_date: string | null }>("SELECT number, method, amount_fils, cheque_date FROM receipts WHERE id = ?", [receiptId]);
      if (!r || r.method !== "cheque" || r.amount_fils <= 0) throw badRequest("That isn't a cheque received");
      if (db.get("SELECT 1 FROM cheque_deposits WHERE receipt_id = ?", [receiptId])) throw conflict(`${r.number} is already deposited`);
      if (r.cheque_date && r.cheque_date > d.date) throw badRequest(`${r.number} is not due until ${formatDay(r.cheque_date)}`);
      // One id per cheque everywhere: paid in from two places, it's one row.
      const id = `deposit-${receiptId}`;
      db.run("INSERT INTO cheque_deposits (id, receipt_id, batch_id, bank_account_id, date, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        id, receiptId, batchId, d.bankAccountId, d.date, userId, now(),
      ]);
      return { id, batchId, receiptId, date: d.date };
    }),
  );
}

/** Our cheques to suppliers not yet cleared by the bank. */
export const chequesIssued = (db: Db) =>
  db.all<{ id: string; number: string; supplier: string; amount_fils: number; cheque_no: string | null; cheque_date: string | null; paid_at: string }>(
    `SELECT p.id, p.number, s.name AS supplier, p.amount_fils, p.cheque_no, p.cheque_date, p.paid_at FROM supplier_payments p JOIN suppliers s ON s.id = p.supplier_id
     WHERE p.method = 'cheque' AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM cheque_clearances c WHERE c.payment_id = p.id) ORDER BY p.paid_at`,
  ).map((p) => ({ paymentId: p.id, number: p.number, supplierName: p.supplier, amountFils: p.amount_fils, chequeNo: p.cheque_no, chequeDate: p.cheque_date, paidAt: p.paid_at }));

export function clearCheques(db: Db, input: unknown, userId: string) {
  const c = chequeClearSchema.parse(input);
  checkNotLocked(db, c.date);
  return db.tx(() =>
    c.paymentIds.map((paymentId) => {
      const p = db.get<{ number: string; method: string; paid_at: string }>("SELECT number, method, paid_at FROM supplier_payments WHERE id = ? AND deleted_at IS NULL", [paymentId]);
      if (!p || p.method !== "cheque") throw badRequest("That isn't a cheque we issued");
      if (db.get("SELECT 1 FROM cheque_clearances WHERE payment_id = ?", [paymentId])) throw conflict(`${p.number} is already cleared`);
      if (c.date < p.paid_at) throw badRequest(`${p.number} was written on ${formatDay(p.paid_at)}: it can't clear before that`);
      const id = `cleared-${paymentId}`;
      db.run("INSERT INTO cheque_clearances (id, payment_id, date, created_by, created_at) VALUES (?, ?, ?, ?, ?)", [id, paymentId, c.date, userId, now()]);
      return { id, paymentId, date: c.date };
    }),
  );
}
