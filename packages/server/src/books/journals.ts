import { journalDraftSchema, journalLineSchema, SYSTEM_ACCOUNTS, VAT_TAG_INFO, VAT_TAGS, type JournalLineInput, type VatTag } from "@ffgp/shared";
import { z } from "zod";
import { newId, now, type Db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { getSettings } from "../settings";
import { addDays, formatDay, postEntry, type PostLine } from "./post";

export const NOT_HERE = "Post from the browser app: this garage's books are kept in the cloud.";

// ── Drafts (editable, synced; may be unbalanced until posted) ─────────────────────────────────────────────────────
const draftLine = z.object({
  accountId: z.string().min(1),
  debitFils: z.number().int().min(0).default(0),
  creditFils: z.number().int().min(0).default(0),
  customerId: z.string().nullable().optional().transform((v) => v ?? null),
  supplierId: z.string().nullable().optional().transform((v) => v ?? null),
  documentId: z.string().nullable().optional().transform((v) => v ?? null),
  memo: z.string().max(200).nullable().optional().transform((v) => v ?? null),
  vatBox: z.enum(VAT_TAGS).nullable().optional().transform((v) => v ?? null),
});
const draftSchema = z.object({
  kind: z.enum(["manual", "opening"]).default("manual"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-01-31"),
  narration: z.string().trim().max(300).default(""),
  lines: z.array(draftLine).max(200).default([]),
});
/** An edit: only what was sent changes (no defaults, so untouched fields stay as they are). */
const draftPatch = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-01-31").optional(),
  narration: z.string().trim().max(300).optional(),
  lines: z.array(draftLine).max(200).optional(),
});

interface DraftRow { id: string; kind: string; date: string; narration: string; lines_json: string; created_by: string | null; created_at: string; updated_at: string }
const draftOut = (d: DraftRow) => ({
  id: d.id, kind: d.kind as "manual" | "opening", date: d.date, narration: d.narration, lines: JSON.parse(d.lines_json) as z.infer<typeof draftLine>[],
  createdBy: d.created_by, createdAt: d.created_at, updatedAt: d.updated_at,
});
export type DraftOut = ReturnType<typeof draftOut>;

// Manual journal drafts are manual journals (status draft); the opening balances draft stays in journal_drafts.
const MANUAL_DRAFTS = "SELECT id, 'manual' AS kind, date, narration, lines_json, created_by, created_at, updated_at FROM manual_journals WHERE status = 'draft' AND deleted_at IS NULL";
export const listDrafts = (db: Db) =>
  db.all<DraftRow>(`SELECT * FROM (SELECT id, kind, date, narration, lines_json, created_by, created_at, updated_at FROM journal_drafts UNION ALL ${MANUAL_DRAFTS}) ORDER BY updated_at DESC`)
    .map(draftOut);
/** Whether this draft is a manual journal (kept in manual_journals). */
export const isManualDraft = (db: Db, id: string) => !!db.get(`${MANUAL_DRAFTS} AND id = ?`, [id]);
const getDraft = (db: Db, id: string) => {
  const d = db.get<DraftRow>("SELECT * FROM journal_drafts WHERE id = ?", [id]) ?? db.get<DraftRow>(`${MANUAL_DRAFTS} AND id = ?`, [id]);
  return d ? draftOut(d) : null;
};

export function createDraft(db: Db, input: unknown, userId: string): DraftOut {
  const d = draftSchema.parse(input);
  const id = newId();
  const t = now();
  if (d.kind === "manual") {
    db.run("INSERT INTO manual_journals (id, date, narration, lines_json, status, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)", [
      id, d.date, d.narration, JSON.stringify(d.lines), userId, t, userId, t,
    ]);
  } else {
    db.run("INSERT INTO journal_drafts (id, kind, date, narration, lines_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      id, d.kind, d.date, d.narration, JSON.stringify(d.lines), userId, t, t,
    ]);
  }
  return getDraft(db, id)!;
}

export function updateDraft(db: Db, id: string, input: unknown): DraftOut {
  const d = getDraft(db, id);
  if (!d) throw notFound("Draft not found");
  const p = draftPatch.parse(input);
  db.run(`UPDATE ${d.kind === "manual" ? "manual_journals" : "journal_drafts"} SET date = ?, narration = ?, lines_json = ?, updated_at = ? WHERE id = ?`, [
    p.date ?? d.date, p.narration ?? d.narration, JSON.stringify(p.lines ?? d.lines), now(), id,
  ]);
  return getDraft(db, id)!;
}

export function deleteDraft(db: Db, id: string): void {
  if (db.run("DELETE FROM manual_journals WHERE id = ? AND status = 'draft'", [id])) return;
  if (!db.run("DELETE FROM journal_drafts WHERE id = ?", [id])) throw notFound("Draft not found");
}

// ── Posted entries ──────────────────────────────────────────────────────────────────────────────────────────────────
interface EntryRow {
  id: string; number: string; date: string; narration: string; source_type: string; source_id: string | null; reverses_id: string | null;
  original_date: string | null; created_by_name: string | null; created_at: string; reversed_by: string | null; source_number: string | null;
}
const SOURCE_NUMBER = `COALESCE((SELECT number FROM documents WHERE id = e.source_id), (SELECT number FROM receipts WHERE id = e.source_id),
  (SELECT supplier_invoice_no FROM goods_receipts WHERE id = e.source_id),
  (SELECT number FROM supplier_returns WHERE id = e.source_id), (SELECT number FROM manual_journals WHERE id = e.source_id))`;
export const ENTRY_SELECT = `SELECT e.*, u.name AS created_by_name, (SELECT r.id FROM journal_entries r WHERE r.reverses_id = e.id) AS reversed_by,
  ${SOURCE_NUMBER} AS source_number FROM journal_entries e LEFT JOIN users u ON u.id = e.created_by`;

export function entryOut(db: Db, e: EntryRow) {
  const lines = db.all<{ id: string; account_id: string; code: string; name: string; debit_fils: number; credit_fils: number; customer_id: string | null; supplier_id: string | null; document_id: string | null; memo: string | null; vat_box: VatTag | null }>(
    `SELECT l.*, a.code, a.name FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY (l.debit_fils = 0), l.position`,
    [e.id],
  );
  // Debits first, then credits, each in stored order (display only; stored positions are never rewritten).
  // A receipt links to its customer (and the invoice it was taken against); a credit transfer to the customer it went
  // to, by name (it has no number of its own), and the invoice it was moved for.
  let customerId: string | null = null;
  let customerName: string | null = null;
  let linked: { id: string; number: string } | null = null;
  if (e.source_type === "receipt" && e.source_id) {
    const r = db.get<{ customer_id: string; did: string | null; dnumber: string | null }>(
      "SELECT r.customer_id, d.id AS did, d.number AS dnumber FROM receipts r LEFT JOIN documents d ON d.id = r.document_id WHERE r.id = ?", [e.source_id]);
    customerId = r?.customer_id ?? null;
    if (r?.did && r.dnumber) linked = { id: r.did, number: r.dnumber };
  } else if (e.source_type === "credit_transfer" && e.source_id) {
    const t = db.get<{ c: string; name: string; did: string | null; dnumber: string | null }>(
      `SELECT t.to_customer_id AS c, c.name, d.id AS did, d.number AS dnumber FROM credit_transfers t JOIN customers c ON c.id = t.to_customer_id
       LEFT JOIN documents d ON d.id = t.document_id WHERE t.id = ?`, [e.source_id]);
    customerId = t?.c ?? null;
    customerName = t?.name ?? null;
    if (t?.did && t.dnumber) linked = { id: t.did, number: t.dnumber };
  }
  return {
    customerId, customerName, linkedDocumentId: linked?.id ?? null, linkedDocumentNumber: linked?.number ?? null,
    id: e.id, number: e.number, date: e.date, narration: e.narration, sourceType: e.source_type, sourceId: e.source_id, sourceNumber: e.source_number,
    reversesId: e.reverses_id, reversedBy: e.reversed_by, originalDate: e.original_date, createdBy: e.created_by_name, createdAt: e.created_at,
    lines: lines.map((l) => ({
      id: l.id, accountId: l.account_id, code: l.code, name: l.name, debitFils: l.debit_fils, creditFils: l.credit_fils,
      customerId: l.customer_id, supplierId: l.supplier_id, documentId: l.document_id, memo: l.memo, vatBox: l.vat_box,
    })),
  };
}
export type EntryOut = ReturnType<typeof entryOut>;

export function getEntry(db: Db, id: string): EntryOut | null {
  const e = db.get<EntryRow>(`${ENTRY_SELECT} WHERE e.id = ?`, [id]);
  return e ? entryOut(db, e) : null;
}

const lockedError = (lockDate: string) => badRequest(`The books are locked up to ${formatDay(lockDate)}`);

/** Refuses a date a person chose inside the locked period (automatic events move to the first open day instead). */
export function checkNotLocked(db: Db, date: string): void {
  const { lockDate, startDate } = getSettings(db).books;
  if (lockDate && date <= lockDate) throw lockedError(lockDate);
  // Once the books have started, nothing a person dates before the start can reach them (it belongs to the opening
  // balances, already entered). Books that start later: today's work is part of their opening position.
  const today = new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
  if (startDate && startDate <= today && date < startDate) throw badRequest(`The books start on ${formatDay(startDate)}: use a date on or after it`);
}

/** Accounts the app keeps in step with documents: a manual journal there would leave them disagreeing. */
const CONTROL: Record<string, string> = {
  [SYSTEM_ACCOUNTS.receivables.id]: "Accounts receivable follows customers' documents: use a credit note or a refund",
  [SYSTEM_ACCOUNTS.inventory.id]: "Inventory follows the stock: use a stock count or Revalue stock",
  [SYSTEM_ACCOUNTS.wip.id]: "Work in progress follows job cards: change the job card",
  [SYSTEM_ACCOUNTS.vat_output.id]: "Output VAT follows invoices and credit notes: use a credit note, or tag the line with its VAT return box",
  [SYSTEM_ACCOUNTS.accumulated_depreciation.id]: "Accumulated depreciation follows the fixed asset register: add or change the asset there",
};

/** Boxes whose VAT can sit on Output VAT: zero-rated (4) and exempt (5) supplies carry none. */
const OUTPUT_VAT_TAGS = new Set<VatTag>(["1", "1adj", "2", "3", "6", "7"]);

/**
 * VAT box tags: a tagged line on Output VAT is a VAT return correction (allowed); Output VAT lines take sales boxes that
 * carry VAT, Input VAT lines expense boxes; an adjustment tag is VAT only. Any other tagged line is the box's amount:
 * sales boxes on income accounts, expense boxes on cost, expense or asset accounts (never bank, cash or VAT payable).
 */
function checkVatBox(l: JournalLineInput, accountType: string, isMoney: boolean): void {
  if (!l.vatBox) return;
  const info = VAT_TAG_INFO[l.vatBox];
  const output = l.accountId === SYSTEM_ACCOUNTS.vat_output.id;
  const input = l.accountId === SYSTEM_ACCOUNTS.vat_input.id;
  if (output && !OUTPUT_VAT_TAGS.has(l.vatBox)) throw badRequest(`Output VAT lines go in a box that carries VAT (1, 2, 3, 6 or 7), not ${info.label}`);
  if (input && info.side !== "expenses") throw badRequest(`Input VAT lines go in an expenses box (9–10), not ${info.label}`);
  if (output || input) return;
  if (info.vatOnly) throw badRequest(`${info.label} is VAT only: put it on Output VAT or Input VAT`);
  const fits = info.side === "sales" ? accountType === "income" : ["expense", "cost_of_sales", "asset"].includes(accountType);
  if (!fits || l.accountId === SYSTEM_ACCOUNTS.vat_payable.id || isMoney) {
    throw badRequest(`${info.label} goes on ${info.side === "sales" ? "an income account" : "a cost, expense or asset account"}: tag the line the amount is for`);
  }
}

/** Accounts a "VAT transfer" journal moves between (VAT from before the books, brought into VAT payable). */
const VAT_ACCOUNTS = new Set([SYSTEM_ACCOUNTS.vat_output.id, SYSTEM_ACCOUNTS.vat_input.id, SYSTEM_ACCOUNTS.vat_payable.id]);

export function checkAccounts(db: Db, lines: JournalLineInput[], opening: boolean): void {
  // Moving VAT between the VAT accounts changes no return (it shows as "not in any box") and no invoice's VAT.
  const vatTransfer = lines.every((l) => VAT_ACCOUNTS.has(l.accountId));
  for (const l of lines) {
    const taggedVat = l.accountId === SYSTEM_ACCOUNTS.vat_output.id && (!!l.vatBox || vatTransfer);
    if (!opening && CONTROL[l.accountId] && !taggedVat) throw badRequest(CONTROL[l.accountId]!);
    const a = db.get<{ active: number; type: string; money_kind: string | null }>("SELECT active, type, money_kind FROM accounts WHERE id = ?", [l.accountId]);
    if (!a) throw badRequest("A line's account doesn't exist");
    if (!a.active) throw badRequest("A line's account is switched off");
    if (!opening) checkVatBox(l, a.type, !!a.money_kind);
  }
}

const toPostLines = (lines: JournalLineInput[]): PostLine[] =>
  lines.map((l) => ({
    accountId: l.accountId, debitFils: l.debitFils, creditFils: l.creditFils, customerId: l.customerId, supplierId: l.supplierId, documentId: l.documentId, memo: l.memo, vatBox: l.vatBox,
  }));

/**
 * Posts a draft. A manual journal: balanced, dated outside the lock. The opening balances: dated the day before the
 * books start, made to balance on Opening balance equity, and only once.
 */
export function postDraft(db: Db, id: string, userId: string, posts: boolean): EntryOut {
  if (!posts) throw conflict(NOT_HERE);
  const d = getDraft(db, id);
  if (!d) throw notFound("Draft not found");
  const opening = d.kind === "opening";
  let lines = d.lines.map((l) => journalLineSchema.parse(l));
  let date = d.date;
  if (opening) {
    const { startDate } = getSettings(db).books;
    if (!startDate) throw badRequest("Set the books start date first (Settings → Books)");
    date = addDays(startDate, -1);
    const diff = lines.reduce((s, l) => s + l.debitFils - l.creditFils, 0);
    if (diff !== 0) {
      lines = [...lines, {
        accountId: SYSTEM_ACCOUNTS.opening_equity.id, debitFils: diff < 0 ? -diff : 0, creditFils: diff > 0 ? diff : 0, customerId: null, supplierId: null, documentId: null,
        memo: "Opening balance equity", vatBox: null,
      }];
    }
  }
  const j = journalDraftSchema.parse({ date, narration: d.narration || (opening ? "Opening balances" : ""), lines });
  checkAccounts(db, j.lines, opening);
  if (!opening) checkNotLocked(db, j.date);
  return db.tx(() => {
    const entryId = postEntry(db, {
      date: j.date, narration: j.narration, sourceType: opening ? "opening" : "manual", sourceId: d.id, postKey: opening ? "opening" : `manual:${d.id}`,
      // Opening balances are before the books (and any VAT return): they carry no VAT box.
      lines: toPostLines(opening ? j.lines.map((l) => ({ ...l, vatBox: null })) : j.lines), userId, allowLocked: opening,
    });
    if (!entryId) throw conflict(opening ? "The opening balances are already posted" : "This draft is already posted");
    db.run("DELETE FROM journal_drafts WHERE id = ?", [d.id]);
    return getEntry(db, entryId)!;
  });
}

const REVERSIBLE = new Set(["manual", "opening", "revaluation"]);

/** Reverses a manual journal (or the opening balances, or a stock revaluation): its mirror, linked to it. */
export function reverseEntry(db: Db, id: string, date: string, userId: string, posts: boolean): EntryOut {
  if (!posts) throw conflict(NOT_HERE);
  const e = getEntry(db, id);
  if (!e) throw notFound("Journal not found");
  if (!REVERSIBLE.has(e.sourceType)) throw badRequest("Automatic entries are corrected through their documents (a credit note, a refund or a stock count)");
  if (e.reversedBy) throw conflict("Already reversed");
  checkNotLocked(db, date);
  const entryId = postEntry(db, {
    date, narration: `Reversal of ${e.number}: ${e.narration}`, sourceType: "reversal", sourceId: e.id, postKey: `reversal:${e.id}`, reversesId: e.id, userId,
    lines: e.lines.map((l) => ({ accountId: l.accountId, debitFils: l.creditFils, creditFils: l.debitFils, customerId: l.customerId, supplierId: l.supplierId, documentId: l.documentId, memo: l.memo, vatBox: l.vatBox })),
  });
  if (!entryId) throw conflict("Already reversed");
  return getEntry(db, entryId)!;
}
