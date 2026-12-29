import { OWNER_ROLE_ID } from "@ffgp/shared";
import {
  adoptAddressText, creditShortFils, legacyPaymentReceipt, newId, now, recomposeAddress, reconcileDocumentStock, releaseOverpayment, retotalExpense,
  settleSupplier, takePaymentBack, writeBillLines, type Db,
} from "@ffgp/server";
import { formatAED } from "@ffgp/shared";
import { changesSince, columns, ownOrigin, syncedColumns, type ChangeEntry, type Row } from "./capture";
import { recomputeDocument, recomputePart, recomputePurchaseOrder } from "./recompute";
import { numState, setState } from "./state";
import { tableInfo, type SyncTable } from "./tables";

export type IssueKind = "unique_rename" | "frozen_invoice" | "apply_failed" | "frozen_payroll" | "frozen_asset" | "unit_taken" | "role_missing" | "cancel_dropped" | "delete_archived"
  | "allocation_trimmed" | "void_undone" | "edit_on_deleted" | "delete_refused" | "held_credit_short";

export interface SyncIssue {
  id: string;
  at: string;
  kind: IssueKind;
  table: string;
  rowId: string;
  message: string;
  detail: unknown;
}

export interface ApplyResult {
  applied: number;
  issues: SyncIssue[];
}

/**
 * Values that must stay unique in a garage, and how the owner knows them. All ignore case; `trim` ones also ignore
 * surrounding spaces (as the table's own unique index does).
 */
interface Unique { col: string; label: string; activeOnly?: boolean; trim?: boolean }
const UNIQUE: Record<string, Unique> = {
  vehicles: { col: "plate", label: "Vehicle plate" },
  users: { col: "username", label: "Username" },
  parts: { col: "part_no", label: "Part number", activeOnly: true },
  promo_codes: { col: "code", label: "Promo code" },
  roles: { col: "name", label: "Role name", trim: true },
};

/** SQL matching a row whose unique value is the same as the `?` that follows. */
const sameValue = (u: Unique) => (u.trim ? `lower(trim(${q(u.col)})) = lower(trim(?))` : `${q(u.col)} = ? COLLATE NOCASE`) + (u.activeOnly ? " AND active = 1" : "");
const shown = (u: Unique, value: unknown) => (u.trim ? String(value).trim() : String(value));

/**
 * What may still change on an issued invoice when it arrives from elsewhere (the issue itself, payments' status, and its
 * cancel: the credit note that cancels it travels as its own document).
 */
const ISSUED_INVOICE_FIELDS = new Set(["status", "issued_at", "updated_at", "cancelled_at", "cancelled_by", "cancel_remark", "cancelled_from"]);
/**
 * The money held for a corrected draft only goes down as it is issued (to what moved to another customer, then nothing,
 * once it is put against it): those changes arrive after the issue itself.
 */
const settlesHeld = (k: string, v: unknown, current: Row) => k === "held_fils" && Number(v) <= Number(current[k] ?? 0);
const CANCEL_FIELDS = ["cancelled_at", "cancelled_by", "cancel_remark", "cancelled_from"];

/** Work for a customer or vehicle: rows that keep one from being deleted elsewhere, and what in them refers to it. */
const WORK: Record<string, [col: string, table: "customers" | "vehicles"][]> = {
  documents: [["customer_id", "customers"], ["vehicle_id", "vehicles"]],
  vehicles: [["customer_id", "customers"]],
  receipts: [["customer_id", "customers"]],
  messages: [["customer_id", "customers"]],
};

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

interface TouchedAddress {
  table: "garage" | "customers" | "suppliers";
  id: string | number;
  /** A part changed: with none left, the address is empty (not one from before the parts). */
  partsChanged?: boolean;
  /** The newest change is a text from a computer that had no parts yet. */
  text?: string | null;
}

interface Ctx {
  db: Db;
  mode: "cloud" | "pc";
  /** Who the changes came from, for messages: a PC's code, or "Fleetfix cloud". */
  from: string;
  own: string;
  issues: SyncIssue[];
  touched: {
    parts: Set<string>; docs: Set<string>; pos: Set<string>; addresses: Map<string, TouchedAddress>; uncancelled: Set<string>;
    /** Suppliers whose bills, payments or allocations changed; expenses that changed. */
    suppliers: Set<string>; expenses: Set<string>;
    /** Customers whose money changed (receipts, credit moved), and the credit transfers that arrived. */
    customers: Set<string>; transfers: Set<string>;
  };
  /** Work to do once the row is written (logging the cloud's own version of it). */
  afterWrite: (() => void)[];
  /** Work to do once every entry is applied (what arrives after a row, in the same change set, counts too). */
  afterAll: (() => void)[];
  /**
   * The cloud's last change_log seq before this change set; how far the pushing PC had pulled (it pushes before it
   * pulls: everything after that it hadn't seen), or else when the earliest use of money in the change set was made.
   */
  startSeq: number;
  pulledSeq: number | null;
  moneyAt: string | null;
}

/**
 * Records an issue. At the cloud it is for the PC the change came from, unless `forDevice` names the one whose change
 * didn't stand (null: made at the cloud itself); only the sending PC's issues go back with its push.
 */
function addIssue(c: Ctx, kind: IssueKind, table: string, rowId: string, message: string, detail: unknown = null, id = newId(), forDevice?: string | null): void {
  const issue: SyncIssue = { id, at: new Date().toISOString(), kind, table, rowId, message, detail };
  const device = c.mode === "cloud" ? (forDevice === undefined ? c.from : forDevice) : null;
  storeIssue(c.db, issue, device);
  if (c.mode === "pc" || device === c.from) c.issues.push(issue);
}

function storeIssue(db: Db, i: SyncIssue, forDevice: string | null = null): void {
  db.run(
    "INSERT OR IGNORE INTO sync_issues (id, at, kind, table_name, row_id, message, detail, for_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [i.id, i.at, i.kind, i.table, i.rowId, i.message, i.detail == null ? null : JSON.stringify(i.detail), forDevice],
  );
}

/**
 * The cloud's issues about a PC's changes after `afterId` (an internal position), so the PC hears of every one
 * even if the reply to its push was lost. Recording them again is harmless: an issue is stored once by its id.
 */
export function issuesFor(db: Db, device: string, afterId: number): { issues: SyncIssue[]; lastId: number } {
  const rows = db.all<{ rid: number; id: string; at: string; kind: IssueKind; table_name: string; row_id: string; message: string; detail: string | null }>(
    "SELECT rowid AS rid, * FROM sync_issues WHERE for_device = ? AND rowid > ? ORDER BY rowid LIMIT 500",
    [device, afterId],
  );
  return {
    issues: rows.map((r) => ({ id: r.id, at: r.at, kind: r.kind, table: r.table_name, rowId: r.row_id, message: r.message, detail: r.detail ? JSON.parse(r.detail) : null })),
    lastId: rows.at(-1)?.rid ?? afterId,
  };
}

/** A PC keeps the issues the cloud reported for its changes, so the owner sees them on the PC too. */
export function recordIssues(db: Db, issues: SyncIssue[]): void {
  db.tx(() => issues.forEach((i) => storeIssue(db, i)));
}

const getRow = (db: Db, t: SyncTable, id: unknown) => db.get<Row>(`SELECT * FROM ${q(t.name)} WHERE ${q(t.key)} = ?`, [id as string]);

/** Logs a row's current state as this database's own change, so it reaches the place the refused/renamed change came from. */
function logOwn(c: Ctx, t: SyncTable, rowId: string, changed: string[]): void {
  const row = getRow(c.db, t, rowId);
  if (!row) return;
  const data = Object.fromEntries(syncedColumns(c.db, t).map((k) => [k, row[k]]));
  c.db.run(
    "INSERT INTO change_log (origin, origin_seq, table_name, row_id, op, data, changed, at) VALUES (?, NULL, ?, ?, 'update', ?, ?, ?)",
    [c.own, t.name, rowId, JSON.stringify(data), JSON.stringify(changed), new Date().toISOString()],
  );
}

function logOwnSet(c: Ctx, docId: string): void {
  const t = tableInfo("document_lines")!;
  const cols = syncedColumns(c.db, t);
  const lines = c.db.all<Row>("SELECT * FROM document_lines WHERE document_id = ? ORDER BY position", [docId]).map((r) => Object.fromEntries(cols.map((k) => [k, r[k]])));
  c.db.run("DELETE FROM change_log WHERE op = 'set' AND table_name = 'document_lines' AND row_id = ?", [docId]);
  c.db.run(
    "INSERT INTO change_log (origin, origin_seq, table_name, row_id, op, data, changed, at) VALUES (?, NULL, 'document_lines', ?, 'set', ?, NULL, ?)",
    [c.own, docId, JSON.stringify(lines), new Date().toISOString()],
  );
}

/** Runs `fn` with change_log attributed to `origin` (then back to what it was). */
function as<T>(db: Db, origin: string, originSeq: number | null, fn: () => T): T {
  const before = db.get<{ origin: string; origin_seq: number | null }>("SELECT origin, origin_seq FROM sync_ctx")!;
  db.run("UPDATE sync_ctx SET origin = ?, origin_seq = ?", [origin, originSeq]);
  try {
    return fn();
  } finally {
    db.run("UPDATE sync_ctx SET origin = ?, origin_seq = ?", [before.origin, before.origin_seq]);
  }
}

/** Columns this PC changed that haven't gone to the cloud yet: the PC's values win for those until it pushes. */
function unpushedColumns(db: Db, own: string, table: string, rowId: string): Set<string> | "all" {
  const rows = db.all<{ op: string; changed: string | null }>(
    "SELECT op, changed FROM change_log WHERE origin = ? AND table_name = ? AND row_id = ? AND seq > ?",
    [own, table, rowId, numState(db, "last_pushed_seq")],
  );
  const cols = new Set<string>();
  for (const r of rows) {
    if (r.op === "insert") return "all";
    for (const col of JSON.parse(r.changed ?? "[]") as string[]) cols.add(col);
  }
  return cols;
}

function hasUnpushedSet(db: Db, own: string, docId: string): boolean {
  return !!db.get("SELECT 1 FROM change_log WHERE origin = ? AND op = 'set' AND row_id = ? AND seq > ?", [own, docId, numState(db, "last_pushed_seq")]);
}

function freeValue(db: Db, table: string, u: Unique, base: string): string {
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`;
    if (!db.get(`SELECT 1 FROM ${q(table)} WHERE ${sameValue(u)}`, [candidate])) return candidate;
  }
}

/** The other row that already holds this unique value, if any. */
function clash(db: Db, table: string, id: string, values: Row, current: Row | undefined): string | null {
  const u = UNIQUE[table];
  if (!u) return null;
  const value = (values[u.col] ?? current?.[u.col]) as string | undefined;
  const active = values.active ?? current?.active ?? 1;
  if (value == null || (u.activeOnly && !active)) return null;
  const other = db.get<{ id: string }>(`SELECT id FROM ${q(table)} WHERE ${sameValue(u)} AND id <> ?`, [value, id]);
  return other?.id ?? null;
}

function writeRow(c: Ctx, t: SyncTable, id: string, data: Row, values: Row, current: Row | undefined): void {
  const local = new Set(columns(c.db, t.name));
  const pick = (r: Row) => Object.entries(r).filter(([k]) => local.has(k));
  if (current) {
    const set = pick(values).filter(([k, v]) => k !== t.key && !same(current[k], v));
    if (!set.length) return;
    c.db.run(`UPDATE ${q(t.name)} SET ${set.map(([k]) => `${q(k)} = ?`).join(", ")} WHERE ${q(t.key)} = ?`, [
      ...set.map(([, v]) => v as string),
      id,
    ]);
  } else {
    const row = pick({ ...data, ...values });
    c.db.run(`INSERT INTO ${q(t.name)} (${row.map(([k]) => q(k)).join(", ")}) VALUES (${row.map(() => "?").join(", ")})`, row.map(([, v]) => v as string));
  }
}

const docNumber = (db: Db, id: unknown) => db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [id as string])?.number ?? "a document";

/**
 * The same estimate or job card converted in two places: both new documents are kept, the first one received keeps
 * the link to what it was converted from (a document converts only once), the other is kept without it.
 */
function conversionClash(c: Ctx, id: string, data: Row, values: Row, current: Row | undefined): Row {
  const source = (values.source_id !== undefined ? values.source_id : current?.source_id) as string | null | undefined;
  if (!source) return values;
  // Credit notes against an invoice aren't conversions: an invoice may have several.
  if ((data.type ?? current?.type) === "credit_note") return values;
  // Nor is a cancelled document (a cancelled draft invoice freed its job card to be invoiced again): only live
  // conversions clash, as the documents_one_conversion index says.
  if ((values.cancelled_at !== undefined ? values.cancelled_at : current?.cancelled_at) != null) return values;
  const other = c.db.get<{ id: string }>(
    "SELECT id FROM documents WHERE source_id = ? AND id <> ? AND type <> 'credit_note' AND cancelled_at IS NULL", [source, id],
  );
  if (!other) return values;
  const number = String(data.number ?? current?.number ?? "A document");
  const message = (kept: string, unlinked: string) =>
    `${docNumber(c.db, source)} was converted in two places, to ${kept} and ${unlinked}. Both are kept; ${unlinked} is no longer linked to ${docNumber(c.db, source)}.`;
  if (c.mode === "cloud") {
    c.afterWrite.push(() => {
      logOwn(c, tableInfo("documents")!, id, ["source_id"]);
      addIssue(c, "unique_rename", "documents", id, message(docNumber(c.db, other.id), number), { kept: other.id, source });
    });
    return { ...values, source_id: null };
  }
  const unpushed = unpushedColumns(c.db, c.own, "documents", other.id);
  const unlink = () => c.db.run("UPDATE documents SET source_id = NULL WHERE id = ?", [other.id]);
  if (unpushed !== "all" && unpushed.size === 0) unlink();
  else {
    as(c.db, c.own, null, unlink);
    addIssue(c, "unique_rename", "documents", other.id, message(number, docNumber(c.db, other.id)), { kept: id, source });
  }
  return values;
}

/** Applies a row change, keeping unique values unique: the cloud renames the incoming row, a PC renames its own. */
function upsert(c: Ctx, t: SyncTable, id: string, data: Row, values: Row, current: Row | undefined): void {
  if (t.name === "documents") {
    values = conversionClash(c, id, data, values, current);
    if (!current && values.source_id === null) data = { ...data, source_id: null };
  }
  const u = UNIQUE[t.name];
  const other = u && u.col in values ? clash(c.db, t.name, id, values, current) : null;
  if (!other || !u) return writeRow(c, t, id, data, values, current);
  const taken = shown(u, values[u.col]);
  if (c.mode === "cloud") {
    // Keep the one that arrived first; the incoming one gets " (2)" and the rename goes back to where it came from.
    const renamed = freeValue(c.db, t.name, u, taken);
    writeRow(c, t, id, data, { ...values, [u.col]: renamed }, current);
    logOwn(c, t, id, [u.col]);
    addIssue(c, "unique_rename", t.name, id, `${u.label} "${taken}" was added in two places. The one from ${c.from} is now "${renamed}".`, {
      kept: other,
      value: taken,
      renamed,
    });
    return;
  }
  // On a PC the cloud's copy is the agreed one, so this PC's own row moves aside.
  const otherRow = getRow(c.db, t, other)!;
  const mine = shown(u, otherRow[u.col]);
  const renamed = freeValue(c.db, t.name, u, mine);
  const unpushed = unpushedColumns(c.db, c.own, t.name, other);
  const pushed = unpushed !== "all" && unpushed.size === 0;
  const rename = () => c.db.run(`UPDATE ${q(t.name)} SET ${q(u.col)} = ? WHERE id = ?`, [renamed, other]);
  if (pushed) {
    // The cloud already has this row and renames it itself; that rename is on its way, so this one isn't sent.
    rename();
  } else {
    as(c.db, c.own, null, rename);
    addIssue(c, "unique_rename", t.name, other, `${u.label} "${mine}" was also added in ${c.from}. The one on this PC is now "${renamed}".`, {
      kept: id,
      value: mine,
      renamed,
    });
  }
  writeRow(c, t, id, data, values, current);
}

function invoiceNumber(c: Ctx, docId: string): string {
  return c.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [docId])?.number ?? "An invoice";
}

/** Issued invoices and credit notes are never changed (the cloud referees them). */
const isFrozen = (db: Db, docId: string) =>
  !!db.get("SELECT 1 FROM documents WHERE id = ? AND ((type = 'invoice' AND status <> 'draft') OR type = 'credit_note')", [docId]);

/** How a document moved on so that it can no longer be cancelled, in the issue's words; null while it hasn't. */
function finishedAs(type: unknown, status: unknown, cancelledFrom: unknown): string | null {
  if (type === "estimate" && status === "converted") return "converted";
  if (type === "jobcard" && (status === "completed" || status === "converted")) return status;
  if (type === "invoice" && status !== "draft" && cancelledFrom === "draft") return "issued";
  return null;
}

const notCancelled = (c: Ctx, docId: string, how: string) => `${docNumber(c.db, docId)} was ${how} on another PC, so it wasn't cancelled.`;

/** A corrected draft whose cancel didn't stand (issued elsewhere): what it held went on it, if anything did. */
function heldBack(c: Ctx, docId: string): string {
  const settled = heldSettlement(c, docId);
  return settled && settled.fils > 0 ? ` The ${formatAED(settled.fils)} held for it is back on the invoice.` : "";
}

/**
 * A cancel against a change that finished the record elsewhere (converted, completed, issued): at the cloud, the
 * finishing change wins whichever arrives first. Returns true when the incoming change is the cancel that came too
 * late: it is dropped and its fields logged back, so the PC that cancelled takes the record as it stands.
 */
function refereeCancel(c: Ctx, t: SyncTable, id: string, data: Row, values: Row, current: Row | undefined): boolean {
  if (!current) {
    // A document made from a cancelled one: its estimate or job card was converted elsewhere.
    if (data.source_id && data.type !== "credit_note") uncancel(c, String(data.source_id), "converted");
    return false;
  }
  // An issued invoice cancelled in two places: the first cancel to arrive stands (each place's credit note stands too).
  if (values.cancelled_at != null && current.cancelled_at != null && !same(values.cancelled_at, current.cancelled_at)
    && current.type === "invoice" && current.cancelled_from !== "draft") {
    const differs = Object.keys(values).filter((k) => !same(current[k], values[k]));
    logOwn(c, t, id, differs);
    // That place's credit note (made at the very moment of its cancel, as the invoice names it) still stands, and so do
    // its refund and corrected draft (made with it; the draft comes after the cancel, so this waits for the whole set).
    const at = values.cancelled_at as string;
    const customer = c.db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [current.customer_id as string])?.name ?? "the customer";
    const fields = Object.fromEntries(differs.map((k) => [k, values[k]]));
    c.afterAll.push(() => {
      const cn = c.db.get<{ number: string }>(
        "SELECT number FROM documents WHERE source_id = ? AND type = 'credit_note' AND created_at = ? ORDER BY seq LIMIT 1", [id, at],
      )?.number ?? "Its credit note";
      const made = (table: string) => `EXISTS (SELECT 1 FROM change_log l WHERE l.table_name = '${table}' AND l.row_id = x.id AND l.op = 'insert' AND l.origin = ?)`;
      const refund = c.db.get<{ number: string; amount_fils: number }>(
        `SELECT number, amount_fils FROM receipts x WHERE document_id = ? AND amount_fils < 0 AND created_at >= ? AND ${made("receipts")} ORDER BY created_at, seq LIMIT 1`,
        [id, at, c.from],
      );
      const draft = c.db.get<{ number: string }>(
        `SELECT number FROM documents x WHERE reissue_of = ? AND type = 'invoice' AND created_at >= ? AND ${made("documents")} ORDER BY created_at, seq LIMIT 1`,
        [id, at, c.from],
      );
      addIssue(c, "cancel_dropped", "documents", id,
        `${docNumber(c.db, id)} was already cancelled on another PC, so it wasn't cancelled again. ${cn} still stands, so ${customer} has been credited twice`
        + `${refund ? ` and ${refund.number} refunded ${formatAED(-refund.amount_fils)}` : ""}${draft ? `; corrected draft ${draft.number} was also made` : ""}`
        + " — check their balance and the drawer.", { fields });
    });
    return true;
  }
  if (values.cancelled_at != null && current.cancelled_at == null) {
    const how = finishedAs(current.type, current.status, data.cancelled_from);
    if (!how) return false;
    const differs = Object.keys(values).filter((k) => !same(current[k], values[k]));
    logOwn(c, t, id, differs);
    const detail = { fields: Object.fromEntries(differs.map((k) => [k, values[k]])) };
    // A corrected draft issued elsewhere: the money held for it went on it, not back to the customer's credit.
    if (current.reissue_of && how === "issued") {
      c.afterAll.push(() => addIssue(c, "cancel_dropped", "documents", id, notCancelled(c, id, how) + heldBack(c, id), detail));
    } else addIssue(c, "cancel_dropped", "documents", id, notCancelled(c, id, how), detail);
    c.touched.uncancelled.add(id);
    c.touched.docs.add(id);
    return true;
  }
  if (current.cancelled_at != null && values.status !== undefined && values.status !== current.status) {
    const how = finishedAs(current.type, values.status, current.cancelled_from);
    if (how) uncancel(c, id, how);
  }
  return false;
}

/**
 * The cancel of a record finished elsewhere is undone, as the cloud's own change; the PC that cancelled it is told.
 *
 * Who cancelled it is read from the cloud's change_log (the latest entry that changed `cancelled_at`): any trim of
 * change_log must keep those entries (or record who cancelled elsewhere first), or the issue goes to no PC.
 *
 * A cancelled draft invoice freed its job card, which the same PC may have invoiced again: once the first invoice is
 * live again (issued elsewhere), the newer conversion is no longer linked, as when a document is converted in two
 * places (conversionClash), so the documents_one_conversion index holds.
 */
function uncancel(c: Ctx, docId: string, how: string): void {
  const d = c.db.get<{ source_id: string | null; type: string; number: string; reissue_of: string | null }>(
    "SELECT source_id, type, number, reissue_of FROM documents WHERE id = ? AND cancelled_at IS NOT NULL", [docId],
  );
  if (!d) return;
  const by = c.db.get<{ origin: string }>(
    `SELECT origin FROM change_log WHERE table_name = 'documents' AND row_id = ? AND changed LIKE '%"cancelled_at"%' ORDER BY seq DESC LIMIT 1`, [docId],
  )?.origin;
  const newer = d.source_id && d.type !== "credit_note"
    ? c.db.get<{ id: string; number: string }>(
      "SELECT id, number FROM documents WHERE source_id = ? AND id <> ? AND type <> 'credit_note' AND cancelled_at IS NULL", [d.source_id, docId],
    )
    : undefined;
  if (newer) {
    // Told to the PC that made the newer one (null: made at the cloud itself).
    const madeBy = c.db.get<{ origin: string }>(
      "SELECT origin FROM change_log WHERE table_name = 'documents' AND row_id = ? AND op = 'insert' ORDER BY seq LIMIT 1", [newer.id],
    )?.origin;
    as(c.db, c.own, null, () => c.db.run("UPDATE documents SET source_id = NULL WHERE id = ?", [newer.id]));
    const source = docNumber(c.db, d.source_id);
    addIssue(c, "unique_rename", "documents", newer.id,
      `${source} was converted in two places, to ${d.number} and ${newer.number}. Both are kept; ${newer.number} is no longer linked to ${source}.`,
      { kept: docId, source: d.source_id }, newId(), madeBy === undefined || madeBy === c.own ? null : madeBy);
    c.touched.docs.add(newer.id);
  }
  as(c.db, c.own, null, () => c.db.run(`UPDATE documents SET ${CANCEL_FIELDS.map((f) => `${q(f)} = NULL`).join(", ")} WHERE id = ?`, [docId]));
  // (Not known, or cancelled at the cloud itself: the issue is the cloud's alone.)
  const forDevice = by === undefined || by === c.own ? null : by;
  // A corrected draft issued elsewhere: the money held for it goes on it (its allocations come after the issue).
  if (d.reissue_of && how === "issued") {
    c.afterAll.push(() => addIssue(c, "cancel_dropped", "documents", docId, notCancelled(c, docId, how) + heldBack(c, docId), null, newId(), forDevice));
  } else addIssue(c, "cancel_dropped", "documents", docId, notCancelled(c, docId, how), null, newId(), forDevice);
  c.touched.uncancelled.add(docId);
  c.touched.docs.add(docId);
}

/** Whether work (documents, vehicles, receipts, messages) refers to this customer or vehicle. */
function hasWork(db: Db, table: string, id: string): boolean {
  return Object.entries(WORK).some(([work, refs]) => refs.some(([col, to]) => to === table && !!db.get(`SELECT 1 FROM ${q(work)} WHERE ${q(col)} = ? LIMIT 1`, [id])));
}

const archivedInstead = (table: string, row: Row, from: string) =>
  `${String(table === "vehicles" ? row.plate : row.name)} was deleted on ${from} but has work from another PC, so it was archived instead.`;

/**
 * A customer or vehicle deleted on one PC while another gave it work: the delete becomes an archive. At the cloud it's
 * its own change, the whole row, so the PC that deleted it gets it back; a PC (whose own work hasn't gone up yet) just
 * keeps it, archived, as the cloud will.
 */
function archiveInstead(c: Ctx, t: SyncTable, id: string, current: Row): void {
  const at = new Date().toISOString();
  const archive = () => {
    c.db.run(`UPDATE ${q(t.name)} SET archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?`, [at, at, id]);
    // As archiving a customer does: their vehicles go with them.
    if (t.name === "customers") c.db.run("UPDATE vehicles SET archived_at = ?, updated_at = ? WHERE customer_id = ? AND archived_at IS NULL", [at, at, id]);
  };
  if (c.mode === "pc") return archive();
  as(c.db, c.own, null, archive);
  addIssue(c, "delete_archived", t.name, id, archivedInstead(t.name, current, c.from));
}

/**
 * Work arriving for a customer or vehicle deleted here brings it back, archived, from the row its delete logged (with
 * its customer first, for a vehicle). At the cloud that's its own change, so every PC has it again; the delete is no
 * longer sent on, and the PC that deleted it is told. Without a logged delete the row fails as before.
 *
 * The cloud's change_log is the only copy of a deleted row: any trim of change_log must keep `delete` entries (or
 * move the deleted rows somewhere this reads first), or work for a deleted customer or vehicle turns into apply_failed.
 */
function revive(c: Ctx, table: "customers" | "vehicles", id: string): void {
  if (c.db.get(`SELECT 1 FROM ${q(table)} WHERE id = ?`, [id])) return;
  const del = c.db.get<{ seq: number; origin: string; data: string }>(
    "SELECT seq, origin, data FROM change_log WHERE table_name = ? AND row_id = ? AND op = 'delete' ORDER BY seq DESC LIMIT 1", [table, id],
  );
  if (!del) return;
  const row = JSON.parse(del.data) as Row;
  if (table === "vehicles" && row.customer_id) revive(c, "customers", String(row.customer_id));
  const at = new Date().toISOString();
  const write = () => writeRow(c, tableInfo(table)!, id, row, { ...row, archived_at: row.archived_at ?? at, updated_at: at }, undefined);
  if (c.mode === "pc") return write();
  as(c.db, c.own, null, write);
  c.db.run("DELETE FROM change_log WHERE seq = ?", [del.seq]);
  const from = del.origin === c.own ? "Fleetfix cloud" : del.origin;
  addIssue(c, "delete_archived", table, id, archivedInstead(table, row, from), null, newId(), del.origin === c.own ? null : del.origin);
}

const lineKept = (c: Ctx, line: Row) =>
  `${String(line.description)} was taken off ${c.db.get<{ number: string }>("SELECT number FROM purchase_orders WHERE id = ?", [String(line.po_id)])?.number ?? "a purchase order"} on one computer but received on another, so it stays on the order.`;

/** What a delivery writes that names its order line. */
const DELIVERED = new Set(["goods_receipt_lines", "stock_movements", "stock_units"]);

/**
 * A delivery arriving for an order line taken off here: the line comes back, from the row its delete logged, as a
 * customer with work does (see revive). At the cloud that's its own change and the delete is no longer sent on.
 */
function revivePoLine(c: Ctx, id: string): void {
  if (c.db.get("SELECT 1 FROM po_lines WHERE id = ?", [id])) return;
  const del = c.db.get<{ seq: number; origin: string; data: string }>(
    "SELECT seq, origin, data FROM change_log WHERE table_name = 'po_lines' AND row_id = ? AND op = 'delete' ORDER BY seq DESC LIMIT 1", [id],
  );
  if (!del) return;
  const row = JSON.parse(del.data) as Row;
  const write = () => writeRow(c, tableInfo("po_lines")!, id, row, row, undefined);
  if (c.mode === "pc") return write();
  as(c.db, c.own, null, write);
  c.db.run("DELETE FROM change_log WHERE seq = ?", [del.seq]);
  addIssue(c, "delete_refused", "po_lines", id, lineKept(c, row), null, newId(), del.origin === c.own ? null : del.origin);
}

function touch(c: Ctx, table: string, row: Row | null, rowId: string): void {
  const s = c.touched;
  // An address is printed from its parts, and the parts may have come from two places.
  const address = (table === "customers" || table === "suppliers") ? { table, id: rowId } as const : table === "garage" || (table === "settings" && rowId === "garage.emirate") ? { table: "garage", id: 1 } as const : null;
  if (address && !s.addresses.has(`${address.table}:${address.id}`)) s.addresses.set(`${address.table}:${address.id}`, { ...address });
  if (table === "parts") s.parts.add(rowId);
  if (table === "stock_movements" && row?.part_id) s.parts.add(String(row.part_id));
  if (table === "stock_movements" && row?.document_id) s.docs.add(String(row.document_id));
  if (table === "documents") s.docs.add(rowId);
  if (table === "document_lines") s.docs.add(rowId);
  // A tyre or battery changed: every document that names it is checked again (two may have fitted it offline).
  if (table === "stock_units") {
    if (row?.document_id) s.docs.add(String(row.document_id));
    for (const d of c.db.all<{ document_id: string }>("SELECT DISTINCT document_id FROM document_lines WHERE unit_ids_json LIKE ?", [`%${rowId}%`])) s.docs.add(d.document_id);
  }
  if ((table === "receipt_allocations" || table === "payments") && row?.document_id) s.docs.add(String(row.document_id));
  if (table === "receipts" && row?.customer_id) s.customers.add(String(row.customer_id));
  if (table === "credit_transfers" && row) {
    s.transfers.add(rowId);
    for (const k of ["from_customer_id", "to_customer_id"]) if (row[k]) s.customers.add(String(row[k]));
  }
  if ((table === "supplier_bills" || table === "supplier_payments") && row?.supplier_id) s.suppliers.add(String(row.supplier_id));
  if (table === "supplier_allocations" && row?.payment_id) {
    const p = c.db.get<{ supplier_id: string }>("SELECT supplier_id FROM supplier_payments WHERE id = ?", [String(row.payment_id)]);
    if (p) s.suppliers.add(p.supplier_id);
  }
  if (table === "expenses") s.expenses.add(rowId);
  if (table === "purchase_orders") s.pos.add(rowId);
  if ((table === "po_lines" || table === "goods_receipts") && row?.po_id) s.pos.add(String(row.po_id));
  if (table === "goods_receipt_lines" && row?.po_line_id) {
    const po = c.db.get<{ po_id: string }>("SELECT po_id FROM po_lines WHERE id = ?", [String(row.po_line_id)]);
    if (po) s.pos.add(po.po_id);
  }
}

/** Applies one entry. Returns false when it was deliberately not applied. */
function applyEntry(c: Ctx, e: ChangeEntry): boolean {
  const t = tableInfo(e.table);
  if (!t) throw new Error(`Unknown table ${e.table}`);

  if (t.set) {
    const docId = e.rowId;
    const incoming = (e.data ?? []) as Row[];
    if (c.mode === "pc") {
      // The cloud's lines win on a PC, unless this PC has newer ones to send, or issued the invoice and hasn't said so yet.
      if (hasUnpushedSet(c.db, c.own, docId)) return false;
      const mine = unpushedColumns(c.db, c.own, "documents", docId);
      if (isFrozen(c.db, docId) && (mine === "all" || mine.has("status"))) return false;
    } else if (isFrozen(c.db, docId)) {
      const cols = syncedColumns(c.db, t);
      const now = c.db.all<Row>("SELECT * FROM document_lines WHERE document_id = ? ORDER BY position", [docId]);
      const key = (rows: Row[]) => JSON.stringify(rows.map((r) => cols.filter((k) => k !== "id").map((k) => r[k] ?? null)));
      if (key(now) === key(incoming)) return false;
      // A credit note arrives already issued, its lines just after it: the first lines it gets are its own.
      // (An issued invoice always has lines; one without them still refuses changes.)
      if (now.length === 0 && c.db.get("SELECT 1 FROM documents WHERE id = ? AND type = 'credit_note'", [docId])) {
        for (const line of incoming) writeRow(c, t, String(line.id), line, line, undefined);
        touch(c, t.name, null, docId);
        return true;
      }
      logOwnSet(c, docId);
      addIssue(c, "frozen_invoice", "documents", docId, `${invoiceNumber(c, docId)} had already been issued, so line changes from ${c.from} were not applied.`, {
        lines: incoming,
      });
      return false;
    }
    c.db.run("DELETE FROM document_lines WHERE document_id = ?", [docId]);
    for (const line of incoming) writeRow(c, t, String(line.id), line, line, undefined);
    touch(c, t.name, null, docId);
    return true;
  }

  const data = (e.data ?? {}) as Row;
  let current = getRow(c.db, t, e.rowId);
  if (e.op === "delete") {
    if (!current) return false;
    if ((t.name === "customers" || t.name === "vehicles") && hasWork(c.db, t.name, e.rowId)) {
      archiveInstead(c, t, e.rowId, current);
      return false;
    }
    // Only a draft bill or journal is deleted for good. One another place has since entered (opened, published, paid)
    // stays: the cloud sends its copy back to the place that deleted the draft.
    if (c.mode === "cloud" && (t.name === "supplier_bills" || t.name === "manual_journals") && current.status !== "draft") {
      logOwn(c, t, e.rowId, syncedColumns(c.db, t));
      addIssue(c, "delete_refused", t.name, e.rowId, `${itemLabel(t.name, current)} had been entered on another computer, so deleting it on ${c.from} was undone.`);
      return false;
    }
    // An order line taken off elsewhere but received here stays: the cloud sends its copy back. A PC just keeps it, as
    // the cloud will once its delivery goes up.
    if (t.name === "po_lines" && c.db.get("SELECT 1 FROM goods_receipt_lines WHERE po_line_id = ?", [e.rowId])) {
      if (c.mode === "cloud") {
        logOwn(c, t, e.rowId, syncedColumns(c.db, t));
        addIssue(c, "delete_refused", t.name, e.rowId, lineKept(c, current));
      }
      return false;
    }
    // A draft bill deleted for good: this database's own copy of its lines goes first.
    if (t.name === "supplier_bills") c.db.run("DELETE FROM supplier_bill_lines WHERE bill_id = ?", [e.rowId]);
    c.db.run(`DELETE FROM ${q(t.name)} WHERE ${q(t.key)} = ?`, [e.rowId]);
    touch(c, t.name, current, e.rowId);
    return true;
  }
  if (t.insertOnly && current) return false;
  // A deleted role (a built-in one too) isn't brought back by an edit made elsewhere before the delete was known.
  if (t.name === "roles" && e.op === "update" && !current) return false;
  if (c.mode === "cloud" && !current && refusedPayAgain(c, t.name, data)) return false;
  // A customer or vehicle deleted here that another place still changed (an edit is work too) comes back first,
  // archived, as the cloud's own row for every PC; the change then applies to it, archived it stays.
  let revived = false;
  if (c.mode === "cloud" && !current && (t.name === "customers" || t.name === "vehicles")) {
    revive(c, t.name, e.rowId);
    current = getRow(c.db, t, e.rowId);
    revived = !!current;
  }

  // Which fields to take: at the cloud, what the change changed (or everything for a new row); at a PC, the
  // cloud's fields that nothing later changed, except ones this PC changed and hasn't pushed yet.
  let fields: string[] = current ? (e.op === "update" || (c.mode === "pc" && e.changed) ? (e.changed ?? []) : Object.keys(data)) : Object.keys(data);
  if (c.mode === "pc" && current) {
    const mine = unpushedColumns(c.db, c.own, t.name, e.rowId);
    if (mine === "all") return false;
    fields = fields.filter((f) => !mine.has(f));
  }
  if (revived) fields = fields.filter((f) => f !== "archived_at");
  const values: Row = Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]]));
  // A new document whose link to what it was converted from was undone at the cloud since (that later change is on its
  // way): a PC takes it unlinked until then, so the stale link can't clash with a conversion that stands here.
  if (c.mode === "pc" && !current && t.name === "documents" && data.source_id != null && e.changed && !e.changed.includes("source_id")) values.source_id = null;

  if (c.mode === "cloud" && t.name === "documents" && refereeCancel(c, t, e.rowId, data, values, current)) return false;
  // A bill, expense, payment or journal deleted here keeps deleted: an edit made elsewhere before the delete was known
  // isn't applied (the delete goes back to the place the edit came from).
  if (c.mode === "cloud" && EDITABLE.has(t.name) && current?.deleted_at && !("deleted_at" in values)
    && Object.keys(values).some((k) => k !== "updated_at" && !same(current[k], values[k]))) {
    logOwn(c, t, e.rowId, ["deleted_at", "deleted_by"]);
    addIssue(c, "edit_on_deleted", t.name, e.rowId, `${itemLabel(t.name, current)} had been deleted on another computer, so changes from ${c.from} were not applied.`, {
      fields: values,
    });
    return false;
  }
  // Issued invoices are refereed by the cloud; a PC takes the cloud's version (its own unpushed fields aside).
  if (c.mode === "cloud" && t.name === "documents" && current && isFrozen(c.db, e.rowId)) {
    const differs = Object.keys(values).filter((k) => !same(current[k], values[k]));
    const refused = differs.filter((k) => !ISSUED_INVOICE_FIELDS.has(k) && !settlesHeld(k, values[k], current));
    if (refused.length) {
      logOwn(c, t, e.rowId, refused);
      addIssue(c, "frozen_invoice", "documents", e.rowId, `${invoiceNumber(c, e.rowId)} had already been issued, so changes from ${c.from} were not applied.`, {
        fields: Object.fromEntries(refused.map((k) => [k, values[k]])),
      });
      return false;
    }
  }
  // A sold or written-off asset left the books as it stood: its figures and its disposal don't change from elsewhere.
  if (c.mode === "cloud" && t.name === "fixed_assets" && current?.disposed_on) {
    const frozen = Object.keys(values).filter((k) => ASSET_FIGURES.has(k) && !same(current[k], values[k]));
    if (frozen.length) {
      logOwn(c, t, e.rowId, frozen);
      addIssue(c, "frozen_asset", "fixed_assets", e.rowId, `${String(current.name)} had already been sold or written off, so changes from ${c.from} were not applied.`, {
        fields: Object.fromEntries(frozen.map((k) => [k, values[k]])),
      });
      return false;
    }
  }
  // A settled employee's dates and pay are what their approved final settlement paid on: refused from elsewhere.
  if (c.mode === "cloud" && t.name === "employees" && current && c.db.get(
    "SELECT 1 FROM settlement_approvals a JOIN final_settlements f ON f.id = a.settlement_id WHERE f.employee_id = ?", [e.rowId])) {
    const frozen = Object.keys(values).filter((k) => SETTLED_COLUMNS.has(k) && !same(current[k], values[k]));
    if (frozen.length) {
      logOwn(c, t, e.rowId, frozen);
      addIssue(c, "frozen_payroll", "employees", e.rowId, `${String(current.name)} has an approved final settlement, so changes to their dates or pay from ${c.from} were not applied.`, {
        fields: Object.fromEntries(frozen.map((k) => [k, values[k]])),
      });
      return false;
    }
  }
  // An approved payroll is kept as approved: its lines don't take later changes from another place.
  if (c.mode === "cloud" && t.name === "payroll_lines") {
    const runId = String((current ?? data).run_id ?? "");
    if (runId && c.db.get("SELECT 1 FROM payroll_approvals WHERE run_id = ?", [runId])) {
      const differs = current ? Object.keys(values).filter((k) => k !== "updated_at" && !same(current[k], values[k])) : Object.keys(values);
      if (differs.length) {
        if (current) logOwn(c, t, e.rowId, differs);
        const month = c.db.get<{ month: string }>("SELECT month FROM payroll_runs WHERE id = ?", [runId])?.month ?? "";
        addIssue(c, "frozen_payroll", "payroll_runs", runId, `The payroll for ${month} had already been approved, so changes from ${c.from} were not applied.`, {
          fields: Object.fromEntries(differs.map((k) => [k, values[k]])),
        });
        return false;
      }
    }
  }
  // Work for a customer or vehicle deleted here: it comes back first, archived.
  for (const [col, to] of WORK[t.name] ?? []) {
    const ref = (current ? { ...current, ...values } : values)[col];
    if (ref) revive(c, to, String(ref));
  }
  if (DELIVERED.has(t.name) && data.po_line_id) revivePoLine(c, String(data.po_line_id));
  upsert(c, t, e.rowId, data, values, current);
  // A bill's lines are kept with it (lines_json); each database keeps its own copy in supplier_bill_lines.
  if (t.name === "supplier_bills" && ("lines_json" in values || !current)) writeBillLines(c.db, e.rowId);
  // An old payment that was still waiting to sync when the update arrived: the receipt the migration would have made.
  if (t.name === "payments" && !current) legacyPaymentReceipt(c.db, data as Parameters<typeof legacyPaymentReceipt>[1]);
  for (const fn of c.afterWrite.splice(0)) fn();
  touch(c, t.name, { ...current, ...data }, e.rowId);
  const address = c.touched.addresses.get(`${t.name}:${t.name === "garage" ? 1 : e.rowId}`);
  if (address && current && t.name !== "settings") {
    // A row logged before migration 27 has no parts in it.
    if (c.mode === "cloud" && "address" in values && !("addr_street" in data)) address.text = values.address as string | null;
    else if (Object.keys(values).some((k) => k.startsWith("addr_"))) {
      address.partsChanged = true;
      address.text = undefined;
    }
  }
  return true;
}

const TABLE_LABELS: Record<string, string> = {
  garage: "the garage details", settings: "a setting", users: "a user", customers: "a customer", vehicles: "a vehicle",
  parts: "a part", suppliers: "a supplier", documents: "a document", purchase_orders: "a purchase order", po_lines: "a purchase order line",
  document_lines: "a document's lines", payments: "a payment", receipts: "a receipt", credit_transfers: "a credit transfer", receipt_allocations: "a payment allocation", document_prints: "a print record", audit_log: "an activity log entry", goods_receipts: "a delivery", goods_receipt_lines: "a delivery line",
  stock_movements: "a stock movement", promo_codes: "a promo code", message_templates: "a message template", roles: "a role",
  supplier_bills: "a bill", expenses: "an expense", supplier_payments: "a supplier payment", supplier_allocations: "a payment allocation",
  manual_journals: "a manual journal", attachments: "an attachment",
};

/** Why a change didn't fit, in words an owner can act on (the database's own message stays in the issue's detail). */
function plainReason(error: unknown): string {
  const m = (error as Error).message ?? "";
  if (/FOREIGN KEY/i.test(m)) return "it refers to something that hasn't arrived here (such as a customer, part or document).";
  const unique = /UNIQUE constraint failed: \w+\.(\w+)/i.exec(m);
  if (unique) return `its ${unique[1]!.replace(/_/g, " ")} is already used by another record here.`;
  if (/CHECK constraint/i.test(m)) return "a value in it isn't allowed here.";
  return "it doesn't fit the garage's data here.";
}

function applyAll(c: Ctx, entries: ChangeEntry[], attribution: (e: ChangeEntry) => [string, number]): number {
  let applied = 0;
  let rolesOrUsers = false;
  for (const e of entries) {
    const [origin, originSeq] = attribution(e);
    if (MONEY_TABLES.has(e.table) && (c.moneyAt === null || e.at < c.moneyAt)) c.moneyAt = e.at;
    c.db.raw.exec("SAVEPOINT sync_entry");
    try {
      if (as(c.db, origin, originSeq, () => applyEntry(c, e))) {
        applied++;
        if (e.table === "roles" || e.table === "users") rolesOrUsers = true;
      }
      c.db.raw.exec("RELEASE sync_entry");
    } catch (error) {
      c.db.raw.exec("ROLLBACK TO sync_entry");
      c.db.raw.exec("RELEASE sync_entry");
      addIssue(c, "apply_failed", e.table, e.rowId, `A change from ${c.from} to ${TABLE_LABELS[e.table] ?? e.table} couldn't be applied: ${plainReason(error)}`, {
        error: (error as Error).message,
        entry: e,
      });
    }
  }
  for (const fn of c.afterAll.splice(0)) fn();
  if (c.mode === "cloud") {
    jobsInvoicedAgain(c);
    reconcileStock(c);
  }
  if (rolesOrUsers) flagRoleless(c);
  // Derived figures, from everything this side now has. At the cloud they're its own changes (every PC hears of a
  // status that changed); on a PC they follow from the cloud's changes, so they aren't sent back.
  const recompute = () => {
    for (const id of c.touched.parts) recomputePart(c.db, id);
    for (const id of c.touched.pos) recomputePurchaseOrder(c.db, id);
    for (const id of c.touched.docs) recomputeDocument(c.db, id);
    for (const a of c.touched.addresses.values()) {
      if (a.text !== undefined) adoptAddressText(c.db, a.table, a.id, a.text);
      else recomposeAddress(c.db, a.table, a.id, a.partsChanged);
    }
  };
  if (c.mode === "pc") as(c.db, "cloud", null, recompute);
  else {
    recompute();
    // Credit moved to a customer whose invoice, issued elsewhere first, stayed with the customer it came from goes back.
    undoStrayTransfers(c);
    // The cloud referees: an invoice now paid more than it owes (payments or a credit note from two places) gives the
    // excess back as the customer's credit — its own change, so every PC hears of it.
    for (const id of c.touched.docs) releaseOverpayment(c.db, id, null);
    // Credit used twice (held for a corrected draft on one PC, used on another): the corrected invoice gives it back.
    trimHeldCredit(c);
    for (const id of c.touched.expenses) retotalExpense(c.db, id);
    for (const id of c.touched.suppliers) settleSuppliers(c, id);
  }
  return applied;
}

/** Bills, expenses, supplier payments and manual journals: edited and deleted in place (deleted_at), refereed at the cloud. */
const EDITABLE = new Set(["supplier_bills", "expenses", "supplier_payments", "manual_journals"]);
function itemLabel(table: string, row: Row): string {
  if (table === "supplier_bills") return `Bill ${String(row.supplier_invoice_no)}`;
  if (table === "expenses") return `Expense ${String(row.number)}`;
  if (table === "supplier_payments") return `Payment ${String(row.number)}`;
  return `Journal ${row.number ? String(row.number) : "(draft)"}`;
}

/** The place whose change last did this to a row (its origin), or null when it was the cloud's own. */
function whoChanged(c: Ctx, table: string, rowId: string, filter: string): string | null {
  const r = c.db.get<{ origin: string }>(
    `SELECT origin FROM change_log WHERE table_name = ? AND row_id = ? AND origin <> ? AND ${filter} ORDER BY seq DESC LIMIT 1`, [table, rowId, c.own]);
  return r?.origin ?? null;
}

/** Credit moved for a document into `to` from `from`, less what was moved back. */
const movedFor = (db: Db, documentId: string, from: string, to: string) => db.get<{ n: number }>(
  `SELECT COALESCE(SUM(CASE WHEN from_customer_id = ? THEN amount_fils ELSE -amount_fils END), 0) AS n FROM credit_transfers
   WHERE document_id = ? AND ((from_customer_id = ? AND to_customer_id = ?) OR (from_customer_id = ? AND to_customer_id = ?))`,
  [from, documentId, from, to, to, from],
)!.n;

/** Moves credit back between customers, as the cloud's own change (insert-only, like every transfer). */
function moveBack(db: Db, from: string, to: string, fils: number, documentId: string): void {
  db.run(
    "INSERT INTO credit_transfers (id, from_customer_id, to_customer_id, amount_fils, document_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)",
    [newId(), from, to, fils, documentId, now()],
  );
}

/**
 * A corrected invoice issued in two places, one of them after moving it to another customer: the first issue to arrive
 * stands, and its customer with it (an issued invoice's customer is frozen at the cloud). Credit the other place moved
 * to its customer for it is moved back (its second payment of the invoice is released as an overpayment).
 */
function undoStrayTransfers(c: Ctx): void {
  for (const id of c.touched.transfers) {
    const t = c.db.get<{ from_customer_id: string; to_customer_id: string; document_id: string | null; customer_id: string | null }>(
      `SELECT t.from_customer_id, t.to_customer_id, t.document_id, d.customer_id FROM credit_transfers t LEFT JOIN documents d ON d.id = t.document_id
       WHERE t.id = ? AND d.type = 'invoice' AND d.status <> 'draft'`, [id],
    );
    if (!t?.document_id || t.customer_id === t.to_customer_id) continue;
    const stray = movedFor(c.db, t.document_id, t.from_customer_id, t.to_customer_id);
    if (stray > 0) moveBack(c.db, t.to_customer_id, t.from_customer_id, stray, t.document_id);
  }
}

/** Entries that use or bring a customer's money. */
const MONEY_TABLES = new Set(["receipts", "receipt_allocations", "credit_transfers"]);

/**
 * What a corrected invoice's issue put against it from its held money, as the cloud has it. It is anchored on the issue
 * (the first entry that took it off draft; an issue elsewhere after that was refused): the allocations the place that
 * issued it made after that, from credit it already had (not a receipt it took after the issue), up to its held money set
 * to 0 when the cloud logged that (it doesn't when the cloud already had 0, from a cancel that came first from another
 * PC: that cancel's own held money set to 0 isn't the settlement), and never more than was held. Issued at the cloud
 * itself, its own entries are ordered by the cloud's seq; from a PC, by that PC's numbering. Returns the settled fils,
 * their receipts, and the settlement's latest seq here, when the issue arrived and where it came from. Null when it
 * wasn't issued as the log has it (or that predates the log).
 */
function heldSettlement(c: Ctx, docId: string): { seq: number; at: string; origin: string; fils: number; receipts: string[] } | null {
  const issue = c.db.get<{ seq: number; at: string; origin: string; origin_seq: number | null }>(
    `SELECT seq, at, origin, origin_seq FROM change_log WHERE table_name = 'documents' AND row_id = ?
       AND json_extract(data, '$.issued_at') IS NOT NULL AND (op = 'insert' OR changed LIKE '%"issued_at"%') ORDER BY seq LIMIT 1`, [docId],
  );
  if (!issue) return null;
  const pos = issue.origin === c.own ? "seq" : "origin_seq";
  const from = issue.origin === c.own ? issue.seq : issue.origin_seq ?? 0;
  const end = c.db.get<{ n: number }>(
    `SELECT ${pos} AS n FROM change_log WHERE table_name = 'documents' AND row_id = ? AND op = 'update' AND origin = ? AND ${pos} >= ?
       AND changed LIKE '%"held_fils"%' AND json_extract(data, '$.held_fils') = 0 ORDER BY seq LIMIT 1`, [docId, issue.origin, from],
  )?.n ?? null;
  const rows = c.db.all<{ receipt_id: string; amount: number; seq: number }>(
    `SELECT a.receipt_id, a.amount_fils AS amount, l.seq FROM receipt_allocations a
     JOIN change_log l ON l.table_name = 'receipt_allocations' AND l.row_id = a.id AND l.op = 'insert' AND l.origin = ?
     WHERE a.document_id = ? AND a.amount_fils > 0 AND l.${pos} > ? AND (? IS NULL OR l.${pos} < ?)
       AND NOT EXISTS (SELECT 1 FROM change_log r WHERE r.table_name = 'receipts' AND r.row_id = a.receipt_id AND r.op = 'insert'
         AND r.origin = ? AND r.${pos} > ?)
     ORDER BY l.seq`, [issue.origin, docId, from, end, end, issue.origin, from],
  );
  // Never more than was held (as far as the log shows it).
  const held = c.db.get<{ n: number | null }>(
    "SELECT MAX(json_extract(data, '$.held_fils')) AS n FROM change_log WHERE table_name = 'documents' AND row_id = ?", [docId],
  )!.n;
  let room = held && held > 0 ? held : Number.POSITIVE_INFINITY;
  let fils = 0;
  const receipts = new Set<string>();
  for (const r of rows) {
    if (room <= 0) break;
    const take = Math.min(r.amount, room);
    fils += take;
    room -= take;
    receipts.add(r.receipt_id);
  }
  return { seq: Math.max(issue.seq, ...rows.map((r) => r.seq)), at: issue.at, origin: issue.origin, fils, receipts: [...receipts] };
}

/**
 * Credit held for a corrected draft and used elsewhere before it was issued (on another PC, offline: spent, refunded,
 * or freed by cancelling the draft there): once the customer has used more than they had, a corrected invoice paid from
 * their held money gives back what's missing (of that held money only, not other payments on it) and owes it again, as
 * the cloud's own change. The settlement is anchored on the issue (see heldSettlement). Only a settlement this change set
 * could have clashed with counts: one that arrived in it, or one the pushing PC hadn't seen when it pushed: past its pull
 * cursor (without a cursor: reached the cloud after this change set's earliest use of money was made). A PC's own
 * settlement is never unseen (a pull leaves out the PC's own changes, so its cursor can stay below them). Any other
 * shortage stays as it was. The ones in this change set go first, then the newest. One moved to another customer also
 * moves that much credit back to the customer it came from. Each is an issue for the place that issued it.
 */
function trimHeldCredit(c: Ctx): void {
  const customers = new Set(c.touched.customers);
  for (const id of c.touched.docs) {
    const d = c.db.get<{ customer_id: string; old_customer: string | null }>(
      "SELECT d.customer_id, o.customer_id AS old_customer FROM documents d LEFT JOIN documents o ON o.id = d.reissue_of WHERE d.id = ? AND d.type = 'invoice'", [id],
    );
    if (!d) continue;
    customers.add(d.customer_id);
    if (d.old_customer) customers.add(d.old_customer);
  }
  for (const customerId of customers) {
    let short = creditShortFils(c.db, customerId);
    if (short <= 0) continue;
    const corrected = c.db.all<{ id: string; customer_id: string }>(
      `SELECT d.id, d.customer_id FROM documents d JOIN documents o ON o.id = d.reissue_of
       WHERE o.customer_id = ? AND d.type = 'invoice' AND d.status <> 'draft' AND d.paid_fils > 0 ORDER BY d.issued_at DESC, d.rowid DESC`, [customerId],
    ).flatMap((d) => {
      const settled = heldSettlement(c, d.id);
      // In this change set, or one the pushing PC hadn't pulled yet when it pushed (without its cursor: arrived after
      // the change set's earliest use of money was made). A PC's own settlement is never one it hadn't seen: a pull
      // leaves out the PC's own changes, so its cursor can stay below them.
      const unseen = (s: { seq: number; at: string; origin: string }) => s.origin !== c.from
        && (c.pulledSeq !== null ? s.seq > c.pulledSeq : c.moneyAt !== null && s.at > c.moneyAt);
      const clashes = settled && settled.fils > 0 && (settled.seq > c.startSeq || unseen(settled));
      return clashes ? [{ ...d, settled, now: settled.seq > c.startSeq }] : [];
    }).sort((a, b) => Number(b.now) - Number(a.now));
    for (const inv of corrected) {
      if (short <= 0) break;
      // What of its held money is still on it (an earlier trim may have taken some back).
      const left = Math.min(inv.settled.fils, c.db.get<{ n: number }>(
        `SELECT COALESCE(SUM(amount_fils), 0) AS n FROM receipt_allocations WHERE document_id = ? AND receipt_id IN (SELECT value FROM json_each(?))`,
        [inv.id, JSON.stringify(inv.settled.receipts)],
      )!.n);
      // Moved to another customer: only the credit that moved can go back.
      const cap = inv.customer_id === customerId ? left : Math.min(left, movedFor(c.db, inv.id, customerId, inv.customer_id));
      if (cap <= 0) continue;
      const fils = takePaymentBack(c.db, inv.id, Math.min(short, cap), null, inv.settled.receipts);
      if (fils <= 0) continue;
      if (inv.customer_id !== customerId) moveBack(c.db, inv.customer_id, customerId, fils, inv.id);
      short -= fils;
      const d = c.db.get<{ number: string; owed: number }>("SELECT number, gross_fils - credited_fils - paid_fils AS owed FROM documents WHERE id = ?", [inv.id])!;
      const device = whoChanged(c, "documents", inv.id, `op = 'update' AND changed LIKE '%"status"%'`);
      addIssue(c, "held_credit_short", "documents", inv.id,
        `${d.number} couldn't take ${formatAED(fils)} of held credit: it was used on another PC. ${d.number} still owes ${formatAED(d.owed)}.`,
        { fils, customerId }, newId(), device);
    }
  }
}

/**
 * The cloud settles a supplier after changes from two places (see settleSupplier): a voided or deleted bill paid
 * elsewhere is open again, and allocations that no longer fit are cut back. Each one is an issue for the place whose
 * change didn't stand; the corrections are the cloud's own changes, so every PC hears of them.
 */
function settleSuppliers(c: Ctx, supplierId: string): void {
  const s = settleSupplier(c.db, supplierId);
  const billNo = (id: string) => c.db.get<{ n: string }>("SELECT supplier_invoice_no AS n FROM supplier_bills WHERE id = ?", [id])?.n ?? "";
  for (const id of s.revived) {
    const device = whoChanged(c, "supplier_bills", id, `op = 'update' AND (changed LIKE '%"status"%' OR changed LIKE '%"deleted_at"%')`);
    addIssue(c, "void_undone", "supplier_bills", id, `Bill ${billNo(id)} was paid on another computer, so it is open again.`, null, newId(), device);
  }
  for (const t of s.trimmed) {
    const payment = c.db.get<{ n: string }>("SELECT number AS n FROM supplier_payments WHERE id = ?", [t.paymentId])?.n ?? "";
    const target = t.target === "bill" ? `bill ${billNo(t.id)}`
      : t.target === "goods_receipt" ? `parts received ${c.db.get<{ n: string | null }>("SELECT supplier_invoice_no AS n FROM goods_receipts WHERE id = ?", [t.id])?.n ?? ""}`
      : "the opening balance";
    const device = whoChanged(c, "supplier_allocations", t.allocationId, "op = 'insert'");
    addIssue(c, "allocation_trimmed", "supplier_payments", t.paymentId, `${formatAED(t.fils)} of payment ${payment} no longer fit ${target}; it stays as an advance.`, t, newId(), device);
  }
}

/**
 * Stock taken for a document is made to match its lines once more, at the cloud only, as the cloud's own change
 * (so the correction reaches every PC). Two places that each took stock for the same job card or invoice
 * would otherwise take it twice.
 */
function reconcileStock(c: Ctx): void {
  // A job card whose cancel didn't stand takes its parts again, even once converted; an issued invoice made from it is
  // squared after it (its stock counts the job card's).
  const again = [...c.touched.uncancelled].filter((id) => c.db.get("SELECT 1 FROM documents WHERE id = ? AND type = 'jobcard'", [id])).flatMap((id) => [
    id, ...c.db.all<{ id: string }>("SELECT id FROM documents WHERE source_id = ? AND type = 'invoice' AND status <> 'draft'", [id]).map((r) => r.id),
  ]);
  for (const docId of [...[...c.touched.docs].filter((id) => !again.includes(id)), ...again]) {
    const doc = c.db.get<{ type: string; status: string; created_by: string | null }>("SELECT type, status, created_by FROM documents WHERE id = ?", [docId]);
    if (!doc) continue;
    const moves = (doc.type === "jobcard" && (doc.status !== "converted" || again.includes(docId))) || (doc.type === "invoice" && doc.status !== "draft");
    if (!moves) continue;
    const before = c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements")!.n;
    // A tyre or battery fitted on two computers offline stays with the earlier document; the other one is told.
    for (const x of reconcileDocumentStock(c.db, docId, doc.created_by as string)) {
      const num = (id: string) => c.db.get<{ number: string | null }>("SELECT number FROM documents WHERE id = ?", [id])?.number ?? "another document";
      addIssue(c, "unit_taken", "documents", x.loserDocId, `${x.partNo} ${x.code} was fitted on ${num(x.winnerDocId)} first, so ${num(x.loserDocId)} needs a different one.`, { unitId: x.unitId });
    }
    if (c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements")!.n === before) continue;
    for (const { part_id } of c.db.all<{ part_id: string }>("SELECT DISTINCT part_id FROM stock_movements WHERE document_id = ?", [docId])) c.touched.parts.add(part_id);
  }
}

/**
 * A draft invoice whose cancel didn't stand is its job card's invoice again: the cancel had sent the job card back to
 * Completed (that change arrives with the cancel, before or after this), so it is Converted once more.
 */
function jobsInvoicedAgain(c: Ctx): void {
  for (const id of c.touched.uncancelled) {
    const job = c.db.get<{ id: string }>(
      "SELECT j.id FROM documents i JOIN documents j ON j.id = i.source_id WHERE i.id = ? AND i.type = 'invoice' AND j.type = 'jobcard' AND j.status = 'completed'", [id],
    );
    if (!job) continue;
    c.db.run("UPDATE documents SET status = 'converted', updated_at = ? WHERE id = ?", [new Date().toISOString(), job.id]);
    c.touched.docs.add(job.id);
  }
}

/**
 * A role deleted on one PC while another gave it to someone (neither knew): that user has no access until the Owner
 * gives them a role. Each place that sees it says so, with the same id (per user and role), so it is stored once.
 */
function flagRoleless(c: Ctx): void {
  const users = c.db.all<{ id: string; name: string; role: string }>(
    "SELECT id, name, role FROM users u WHERE active = 1 AND role <> ? AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.id = u.role)",
    [OWNER_ROLE_ID],
  );
  for (const u of users) {
    const id = `role_missing-${u.id}-${u.role}`;
    if (c.db.get("SELECT 1 FROM sync_issues WHERE id = ?", [id])) continue;
    addIssue(c, "role_missing", "users", u.id,
      `${u.name} has no role (it was deleted on another PC). They can't use the app until the Owner gives them a role.`, { role: u.role }, id);
  }
}

const newCtx = (db: Db, mode: Ctx["mode"], from: string): Ctx => ({
  db,
  mode,
  from,
  own: ownOrigin(db),
  issues: [],
  touched: {
    parts: new Set(), docs: new Set(), pos: new Set(), addresses: new Map(), uncancelled: new Set(), suppliers: new Set(), expenses: new Set(),
    customers: new Set(), transfers: new Set(),
  },
  afterWrite: [],
  afterAll: [],
  startSeq: db.get<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM change_log")!.n,
  pulledSeq: null,
  moneyAt: null,
});

/**
 * The cloud applies a PC's pushed changes, field by field, in one transaction. Entries it already applied from
 * that PC (a page sent again after a lost reply) are skipped.
 */
/** `pulledSeq`: how far the pushing PC had pulled from the cloud when it pushed (its last_pulled_seq). */
export function applyAtCloud(db: Db, from: string, entries: ChangeEntry[], pulledSeq?: number): ApplyResult & { lastOriginSeq: number } {
  return db.tx(() => {
    const last = db.get<{ last_origin_seq: number }>("SELECT last_origin_seq FROM sync_peers WHERE device_code = ?", [from])?.last_origin_seq ?? 0;
    // Integration keys are only ever set at the cloud: one arriving from a PC (made or changed there) is ignored,
    // so a PC can't point the cloud's provider calls, with their tokens, somewhere else.
    const fresh = entries.filter((e) => e.originSeq > last && !(e.table === "settings" && e.rowId.startsWith("secret.integration.")));
    const c = newCtx(db, "cloud", from);
    c.pulledSeq = pulledSeq ?? null;
    const applied = applyAll(c, fresh, (e) => [from, e.originSeq]);
    const lastOriginSeq = Math.max(last, ...entries.map((e) => e.originSeq));
    db.run(
      "INSERT INTO sync_peers (device_code, last_origin_seq) VALUES (?, ?) ON CONFLICT(device_code) DO UPDATE SET last_origin_seq = excluded.last_origin_seq",
      [from, lastOriginSeq],
    );
    return { applied, lastOriginSeq, issues: c.issues };
  });
}

/** A PC applies the cloud's changes and, in the same transaction, remembers how far it got. */
export function applyAtPc(db: Db, entries: ChangeEntry[]): ApplyResult & { lastSeq: number } {
  return db.tx(() => {
    const last = numState(db, "last_pulled_seq");
    const fresh = entries.filter((e) => e.seq > last);
    const c = newCtx(db, "pc", "Fleetfix cloud");
    const applied = applyAll(c, fresh, (e) => ["cloud", e.seq]);
    const lastSeq = Math.max(last, ...entries.map((e) => e.seq));
    setState(db, "last_pulled_seq", String(lastSeq));
    return { applied, lastSeq, issues: c.issues };
  });
}

/**
 * What the cloud sends a PC: its changes since `afterSeq` that didn't come from that PC, each trimmed to the
 * fields no later change overwrote. (Without the trim, a PC would take an older browser edit over its own newer
 * one that the cloud already has.)
 */
export function changesFor(db: Db, afterSeq: number, device: string, limit = 500): ChangeEntry[] {
  return changesSince(db, afterSeq, device, limit).map((e) => {
    const t = tableInfo(e.table);
    if (!t || t.set || t.insertOnly || (e.op !== "insert" && e.op !== "update")) return e;
    const later = db.all<{ op: string; changed: string | null }>("SELECT op, changed FROM change_log WHERE table_name = ? AND row_id = ? AND seq > ?", [
      e.table,
      e.rowId,
      e.seq,
    ]);
    const overwritten = new Set<string>();
    for (const l of later) for (const col of JSON.parse(l.changed ?? "[]") as string[]) overwritten.add(col);
    const base = e.op === "update" ? (e.changed ?? []) : Object.keys((e.data ?? {}) as Row);
    return { ...e, changed: base.filter((col) => !overwritten.has(col)) };
  });
}

const ASSET_FIGURES = new Set(["account_id", "cost_fils", "in_use_from", "life_months", "residual_fils", "opening_depreciation_fils", "disposed_on", "proceeds_fils", "proceeds_account_id"]);
const SETTLED_COLUMNS = new Set(["join_date", "left_date", "basic_fils", "housing_fils", "transport_fils", "other_allowance_fils", "leave_balance_days", "leave_balance_date"]);

/**
 * A leaver's last month is paid once: by the payroll that includes them, or by their final settlement's salary. An
 * approval arriving that would pay it a second time (two places, each unaware of the other) is refused with an issue.
 */
function refusedPayAgain(c: Ctx, table: string, data: Row): boolean {
  const settledSalary = (employeeId: string, month: string) => c.db.all<{ snapshot_json: string }>(
    "SELECT a.snapshot_json FROM settlement_approvals a JOIN final_settlements f ON f.id = a.settlement_id WHERE f.employee_id = ?", [employeeId],
  ).some((a) => {
    const x = JSON.parse(a.snapshot_json) as { lastDay: string; items: { key: string; amountFils: number }[] };
    return x.lastDay.slice(0, 7) === month && (x.items.find((i) => i.key === "salary")?.amountFils ?? 0) > 0;
  });
  if (table === "payroll_approvals") {
    const month = c.db.get<{ month: string }>("SELECT month FROM payroll_runs WHERE id = ?", [String(data.run_id)])?.month;
    if (!month) return false;
    const lines = (JSON.parse(String(data.snapshot_json)) as { lines: { employeeId: string; name: string }[] }).lines;
    const twice = lines.find((l) => settledSalary(l.employeeId, month));
    if (!twice) return false;
    addIssue(c, "frozen_payroll", "payroll_runs", String(data.run_id),
      `The payroll for ${month} from ${c.from} was not approved here: it pays ${twice.name}, whose final settlement already paid that month. Take them out of it and approve again.`, {});
    return true;
  }
  if (table === "settlement_approvals") {
    const x = JSON.parse(String(data.snapshot_json)) as { employeeId: string; name: string; lastDay: string; items: { key: string; amountFils: number }[] };
    if ((x.items.find((i) => i.key === "salary")?.amountFils ?? 0) <= 0) return false;
    const paid = c.db.all<{ snapshot_json: string }>(
      "SELECT a.snapshot_json FROM payroll_approvals a JOIN payroll_runs r ON r.id = a.run_id WHERE r.month = ?", [x.lastDay.slice(0, 7)],
    ).some((a) => (JSON.parse(a.snapshot_json) as { lines: { employeeId: string }[] }).lines.some((l) => l.employeeId === x.employeeId));
    if (!paid) return false;
    addIssue(c, "frozen_payroll", "final_settlements", String(data.settlement_id),
      `${x.name}'s final settlement from ${c.from} was not approved here: that month's payroll already paid them. Set its salary to 0 and approve again.`, {});
    return true;
  }
  return false;
}

