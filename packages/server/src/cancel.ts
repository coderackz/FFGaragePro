import { can, cancelAction, CANCELLABLE_FROM, dubaiDate, poLineTotalFils, STATUS_LABELS, type Action, type CancelInput, type DocType, PAYMENT_METHODS } from "@ffgp/shared";
import { audit } from "./audit";
import type { SessionUser } from "./auth";
import { now, type Db } from "./db";
import { badRequest, forbidden, HttpError, notFound } from "./errors";
import { availableCreditAfterCancelFils, availableOf, customerBalance, heldCreditFils } from "./ledger";
import { reconcileDocumentStock } from "./stock";

// Cancelling an estimate, job card or draft invoice: it stays, marked cancelled with a remark, who and when, and can no
// longer change. A job card's parts go back on the shelf (but those kept as fitted or used), its parts requests not
// ordered yet are cancelled, and a draft invoice frees its job card to be invoiced again. An issued invoice is cancelled
// by a credit note for everything left on it (issued by the caller, who holds the number reserved for it); its job card
// stays invoiced (the credit note puts the parts back, so billing again is a new invoice, not the job card again).

type PaymentMethod = (typeof PAYMENT_METHODS)[number];

interface CancelDoc {
  id: string; type: DocType; number: string; status: string; source_id: string | null; for_job_id: string | null; cancelled_at: string | null;
  reissue_of: string | null;
}
const getDoc = (db: Db, id: string) =>
  db.get<CancelDoc>("SELECT id, type, number, status, source_id, for_job_id, cancelled_at, reissue_of FROM documents WHERE id = ?", [id]);

/** A cancelled document is read-only: every change to it is refused (409, code `cancelled`). */
export function refuseCancelled(doc: { number: string; cancelled_at: string | null }): void {
  if (doc.cancelled_at) throw new HttpError(409, `${doc.number} was cancelled`, "cancelled");
}

/** Why this document can't be cancelled (whoever asks), or null when it can. */
function refusal(d: CancelDoc): HttpError | null {
  if (d.cancelled_at) return new HttpError(409, `${d.number} was already cancelled`, "cancelled");
  if (d.type === "credit_note") return new HttpError(409, "A credit note can't be cancelled");
  const label = STATUS_LABELS[d.status] ?? d.status;
  if (d.type === "jobcard" && d.status === "converted") return new HttpError(409, `${d.number} is ${label} — cancel its invoice instead`);
  if (!CANCELLABLE_FROM[d.type].includes(d.status)) return new HttpError(409, `${d.number} is ${label} — cancel the newer record instead`);
  return null;
}

const isIssuedInvoice = (d: CancelDoc) => d.type === "invoice" && d.status !== "draft";

/** What an issued invoice still has to credit (its gross less its credit notes) and what's been paid on it. */
function moneyOf(db: Db, id: string): { leftFils: number; paidFils: number; leavesCreditFils: number } {
  const m = db.get<{ gross_fils: number; credited_fils: number; paid_fils: number }>("SELECT gross_fils, credited_fils, paid_fils FROM documents WHERE id = ?", [id])!;
  const leftFils = Math.max(0, m.gross_fils - m.credited_fils);
  // Paid beyond what's owed once it's all credited: the customer keeps that as credit.
  return { leftFils, paidFils: m.paid_fils, leavesCreditFils: Math.max(0, m.paid_fils - (m.gross_fils - m.credited_fils - leftFils)) };
}

/** The parts of an issued invoice that a credit note for what's left puts back on the shelf (same rule as issueCreditNote). */
const invoiceShelfParts = (db: Db, invoiceId: string) =>
  db.all<{ lineId: string; description: string; qty: number }>(
    `SELECT dl.id AS lineId, COALESCE(NULLIF(TRIM(dl.description), ''), p.name) AS description,
       ROUND(dl.qty - COALESCE((SELECT SUM(cl.qty) FROM document_lines cl JOIN documents c ON c.id = cl.document_id
         WHERE cl.source_line_id = dl.id AND c.type = 'credit_note' AND c.status = 'issued'), 0), 3) AS qty
     FROM document_lines dl JOIN parts p ON p.id = dl.part_id
     WHERE dl.document_id = ? AND dl.kind = 'part' AND dl.supplied_by = 'garage' AND (p.stocked = 1 OR p.is_kit = 1 OR dl.kit_json IS NOT NULL)
     ORDER BY dl.position`,
    [invoiceId],
  ).filter((l) => l.qty > 0);

/** The money side of the cancel window for an issued invoice. */
function creditNoteOf(db: Db, id: string): NonNullable<CancelCheck["creditNote"]> {
  const m = moneyOf(db, id);
  const d = db.get<{ customer_id: string; doc_date: string | null; issued_at: string | null }>("SELECT customer_id, doc_date, issued_at FROM documents WHERE id = ?", [id])!;
  const walkIn = !!db.get<{ w: number }>("SELECT walk_in AS w FROM customers WHERE id = ?", [d.customer_id])?.w;
  return {
    creditFils: m.leftFils, paidFils: m.paidFils, leavesCreditFils: m.leavesCreditFils,
    refundableFils: Math.min(m.paidFils, availableCreditAfterCancelFils(db, d.customer_id, id, m.leftFils)),
    lastMethod: lastMethodOf(db, id), walkIn, invoiceDate: d.doc_date ?? dubaiDate(d.issued_at ?? now()),
  };
}

/** How an invoice was last paid (its newest payment's method), or null when nothing was put against it. */
const lastMethodOf = (db: Db, id: string) => db.get<{ method: PaymentMethod }>(
  `SELECT r.method FROM receipt_allocations a JOIN receipts r ON r.id = a.receipt_id
   WHERE a.document_id = ? AND r.amount_fils > 0 AND a.amount_fils > 0 ORDER BY r.received_at DESC, r.seq DESC, r.rowid DESC LIMIT 1`,
  [id],
)?.method ?? null;

/**
 * The money side of the cancel window for a corrected draft holding money: it becomes the credit of the old invoice's
 * customer (who the money belongs to until the draft is issued), as much of it as they still have. Null when it holds
 * nothing.
 */
function heldOf(db: Db, id: string): NonNullable<CancelCheck["held"]> | null {
  const d = db.get<{ held_fils: number; reissue_of: string | null }>("SELECT held_fils, reissue_of FROM documents WHERE id = ?", [id])!;
  if (!d.reissue_of || d.held_fils <= 0) return null;
  const old = db.get<{ id: string; number: string; customer_id: string; doc_date: string | null; issued_at: string | null; name: string; walk_in: number }>(
    "SELECT o.id, o.number, o.customer_id, o.doc_date, o.issued_at, c.name, c.walk_in FROM documents o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?",
    [d.reissue_of],
  )!;
  // Once it's cancelled, what it held is ordinary credit again (the other drafts' held money stays held).
  const refundableFils = Math.min(d.held_fils, availableOf(customerBalance(db, old.customer_id).creditFils, heldCreditFils(db, old.customer_id) - d.held_fils));
  return {
    heldFils: d.held_fils, refundableFils, customerName: old.name, walkIn: !!old.walk_in, oldNumber: old.number,
    invoiceDate: old.doc_date ?? dubaiDate(old.issued_at ?? now()), lastMethod: lastMethodOf(db, old.id),
  };
}

/** The checks of cancelling (exists, may, can be), for a caller that reserves a number before cancelling. */
export function assertCancellable(db: Db, docId: string, user: SessionUser): void {
  const d = getDoc(db, docId);
  if (!d) throw notFound("Document not found");
  if (!can(user, cancelAction(d.type, d.status))) throw forbidden();
  const refused = refusal(d);
  if (refused) throw refused;
}

/** A job card In progress or QC may have fitted or used some of its parts: those can be kept on it when it's cancelled. */
const keepsParts = (d: CancelDoc) => d.type === "jobcard" && (d.status === "in_progress" || d.status === "qc");

/** A job card's lines that took parts off the shelf: stocked parts (or kits of them) the garage supplied. */
const shelfLines = (db: Db, jobId: string) =>
  db.all<{ lineId: string; description: string; qty: number }>(
    `SELECT dl.id AS lineId, COALESCE(NULLIF(TRIM(dl.description), ''), p.name) AS description, dl.qty FROM document_lines dl JOIN parts p ON p.id = dl.part_id
     WHERE dl.document_id = ? AND dl.kind = 'part' AND dl.supplied_by = 'garage' AND (p.stocked = 1 OR p.is_kit = 1 OR dl.kit_json IS NOT NULL)
     ORDER BY dl.position`,
    [jobId],
  );

/** The job card's parts requests not ordered yet (no vendor chosen): the requests holding its parts. */
const openRequests = (db: Db, jobId: string) =>
  db.all<{ id: string }>(
    `SELECT DISTINCT po.id FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
     WHERE pl.job_document_id = ? AND po.supplier_id IS NULL AND po.status = 'draft'`,
    [jobId],
  );

/** The other half of the estimate ↔ job card pair: the estimate made for the job card or converted into it, and back. */
function pairOf(db: Db, d: CancelDoc): CancelDoc | null {
  if (d.type === "jobcard") {
    const made = db.get<{ id: string }>("SELECT id FROM documents WHERE for_job_id = ? AND type = 'estimate' ORDER BY created_at DESC, rowid DESC LIMIT 1", [d.id]);
    const from = d.source_id ? getDoc(db, d.source_id) : null;
    return made ? getDoc(db, made.id) ?? null : from?.type === "estimate" ? from : null;
  }
  if (d.type === "estimate") {
    if (d.for_job_id) return getDoc(db, d.for_job_id) ?? null;
    const job = db.get<{ id: string }>("SELECT id FROM documents WHERE source_id = ? AND type = 'jobcard' ORDER BY created_at DESC, rowid DESC LIMIT 1", [d.id]);
    return job ? getDoc(db, job.id) ?? null : null;
  }
  return null;
}

/** A note on an estimate or job card whose other half was cancelled ("Its estimate was cancelled"), else null. */
export function linkedCancelled(db: Db, docId: string): string | null {
  const d = getDoc(db, docId);
  const other = d && pairOf(db, d);
  if (!other?.cancelled_at) return null;
  return other.type === "estimate" ? "Its estimate was cancelled" : "Its job card was cancelled";
}

/**
 * What happens to the record linked to this one: a draft invoice's job card goes back (not a corrected draft's: its
 * job card stays invoiced); an issued invoice's stays invoiced; an estimate's job card stays.
 */
function linkedNote(db: Db, d: CancelDoc): string | null {
  if (d.type === "invoice" && d.source_id) {
    const job = getDoc(db, d.source_id);
    if (job?.type !== "jobcard" || job.status !== "converted") return null;
    return isIssuedInvoice(d) || d.reissue_of ? `${job.number} stays invoiced` : `${job.number} goes back to Completed`;
  }
  const other = pairOf(db, d);
  return other && !other.cancelled_at ? `${other.number} isn't cancelled with it` : null;
}

export interface CancelCheck {
  allowed: boolean;
  reason: string | null;
  needs: Action;
  parts: { lineId: string; description: string; qty: number }[];
  ordered: { poNumber: string; supplier: string; description: string; qty: number }[];
  requestsToCancel: number;
  linked: string | null;
  /**
   * `refundableFils`: the most that can be refunded in the same action (what was paid on it, never more than the
   * customer's credit once the credit note is in). `lastMethod`: how the newest payment on it was made.
   */
  creditNote: {
    creditFils: number; paidFils: number; leavesCreditFils: number; refundableFils: number; lastMethod: PaymentMethod | null;
    walkIn: boolean; invoiceDate: string;
  } | null;
  /**
   * A corrected draft holding money: what it holds, which becomes the credit of the old invoice's customer when it's
   * cancelled (`refundableFils`: as much of it as they still have; a walk-in is refunded that instead).
   */
  held: {
    heldFils: number; refundableFils: number; customerName: string; walkIn: boolean; oldNumber: string; invoiceDate: string; lastMethod: PaymentMethod | null;
  } | null;
  /** An issued invoice: its garage-supplied shelf parts that would go back on the shelf (what's still uncredited). */
  invoiceParts: { lineId: string; description: string; qty: number }[];
  /** A job card: what the books write off when it's cancelled with every shelf part going back (more if some are kept). */
  writeOff: { fils: number; bought: { description: string; qty: number }[] } | null;
}

/**
 * What a cancelled job card leaves in work in progress when its shelf parts all go back: the parts bought and received
 * for this job that don't go on the shelf (their delivery cost went straight to the job, as postGoodsReceipts posts it).
 * The books write it off (postCancelledJobs), so the cancel window says so first.
 */
function writeOffOf(db: Db, jobId: string): NonNullable<CancelCheck["writeOff"]> {
  const rows = db.all<{ description: string; qty: number; fils: number }>(
    `SELECT pl.description, SUM(gl.qty) AS qty, SUM(ROUND(gl.qty * gl.unit_cost_fils)) AS fils
     FROM goods_receipt_lines gl JOIN po_lines pl ON pl.id = gl.po_line_id LEFT JOIN parts p ON p.id = pl.part_id
     WHERE pl.job_document_id = ? AND NOT (pl.part_id IS NOT NULL AND COALESCE(p.stocked, 0) = 1)
     GROUP BY pl.id HAVING SUM(gl.qty) > 0 ORDER BY MIN(gl.rowid)`,
    [jobId],
  );
  return { fils: rows.reduce((s, r) => s + r.fils, 0), bought: rows.map((r) => ({ description: r.description, qty: r.qty })) };
}

/** What the cancel window shows: whether this user may cancel the document, and what cancelling it will do. */
export function cancelCheck(db: Db, docId: string, user: SessionUser): CancelCheck {
  const d = getDoc(db, docId);
  if (!d) throw notFound("Document not found");
  const needs = cancelAction(d.type, d.status);
  const refused = refusal(d);
  const allowed = !refused && can(user, needs);
  const job = d.type === "jobcard" && !d.cancelled_at;
  const money = isIssuedInvoice(d) && !d.cancelled_at;
  return {
    allowed,
    reason: refused?.message ?? (allowed ? null : forbidden().message),
    needs,
    parts: job && keepsParts(d) ? shelfLines(db, d.id) : [],
    ordered: job
      ? db.all<{ poNumber: string; supplier: string; description: string; qty: number }>(
        `SELECT po.number AS poNumber, s.name AS supplier, pl.description, pl.qty FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
         JOIN suppliers s ON s.id = po.supplier_id
         WHERE pl.job_document_id = ? AND po.status <> 'cancelled' ORDER BY po.created_at, po.rowid, pl.position`,
        [d.id],
      )
      : [],
    requestsToCancel: job ? openRequests(db, d.id).length : 0,
    linked: d.cancelled_at ? null : linkedNote(db, d),
    creditNote: money ? creditNoteOf(db, d.id) : null,
    held: d.type === "invoice" && d.status === "draft" && !d.cancelled_at ? heldOf(db, d.id) : null,
    invoiceParts: money ? invoiceShelfParts(db, d.id) : [],
    writeOff: job ? writeOffOf(db, d.id) : null,
  };
}

/** Takes a job card's parts off its requests that have no vendor yet; a request left with nothing is cancelled. */
function cancelRequests(db: Db, jobId: string): void {
  const t = now();
  for (const { id: poId } of openRequests(db, jobId)) {
    for (const { id } of db.all<{ id: string }>("SELECT id FROM po_lines WHERE po_id = ? AND job_document_id = ?", [poId, jobId])) {
      db.run("UPDATE document_lines SET po_line_id = NULL WHERE po_line_id = ?", [id]);
      // Vendors' prices for it go with it.
      db.run("DELETE FROM po_quote_prices WHERE po_line_id = ?", [id]);
      db.run("DELETE FROM po_lines WHERE id = ?", [id]);
    }
    const left = db.all<{ id: string; qty: number; unit_cost_fils: number; pack_size: number | null; pack_cost_fils: number | null }>(
      "SELECT id, qty, unit_cost_fils, pack_size, pack_cost_fils FROM po_lines WHERE po_id = ?", [poId],
    );
    const net = left.reduce((sum, l) => sum + poLineTotalFils(
      { qty: l.qty, unitCostFils: l.unit_cost_fils, packSize: l.pack_size, packCostFils: l.pack_cost_fils },
      db.all<{ qty: number; unitCostFils: number }>("SELECT qty, unit_cost_fils AS unitCostFils FROM goods_receipt_lines WHERE po_line_id = ?", [l.id]),
    ), 0);
    db.run("UPDATE purchase_orders SET status = ?, net_fils = ?, version = version + 1, updated_at = ? WHERE id = ?", [left.length ? "draft" : "cancelled", net, t, poId]);
  }
}

/**
 * Cancels a document with the user's remark, in one transaction (call inside db.tx). A job card In progress or QC
 * keeps the part lines named in `keepLineIds` (fitted or used: they stay taken, and the books write them off); its
 * other parts go back on the shelf. An issued invoice is credited first: `issueCredit` issues the full credit note (the
 * route reserves its number beforehand) and returns its id, or null when there is nothing left to credit. `reissue`
 * (cancel and re-issue) makes the corrected draft once the invoice is cancelled, and returns its id, which this returns.
 */
export function cancelDocument(
  db: Db, docId: string, input: CancelInput, user: SessionUser, issueCredit?: () => string | null, refund?: () => string | null, reissue?: () => string,
): string | null {
  const d = getDoc(db, docId);
  if (!d) throw notFound("Document not found");
  if (!can(user, cancelAction(d.type, d.status))) throw forbidden();
  const refused = refusal(d);
  if (refused) throw refused;
  const parts = keepsParts(d) ? shelfLines(db, d.id) : [];
  const keep = keepsParts(d) ? [...new Set(input.keepLineIds)] : [];
  for (const id of keep) if (!parts.some((p) => p.lineId === id)) throw badRequest(`That line isn't one of the parts on ${d.number}`);
  let creditNoteId: string | null = null;
  let refundId: string | null = null;
  if (isIssuedInvoice(d)) {
    if (!issueCredit) throw new Error("Cancelling an issued invoice needs its credit note");
    creditNoteId = issueCredit();
    // The refund goes out after the credit note is in (it is the credit note that frees the money to refund).
    refundId = refund ? refund() : null;
  }
  // Cancelled at the very moment of its credit note (that is how the invoice names the credit note that cancelled it).
  const t = creditNoteId ? db.get<{ created_at: string }>("SELECT created_at FROM documents WHERE id = ?", [creditNoteId])!.created_at : now();
  db.run("UPDATE documents SET cancelled_at = ?, cancelled_by = ?, cancel_remark = ?, cancelled_from = ?, updated_at = ? WHERE id = ?", [
    t, user.id, input.remark, d.status, t, d.id,
  ]);
  for (const id of keep) db.run("UPDATE document_lines SET cancel_keep = 1 WHERE id = ?", [id]);
  // Parts it took from the shelf: all back but those kept (a job card still Open took none).
  const returned = d.type === "jobcard" && d.status !== "open" ? shelfLines(db, d.id).length - keep.length : 0;
  if (d.type === "jobcard") {
    reconcileDocumentStock(db, d.id, user.id, { block: false });
    cancelRequests(db, d.id);
  }
  // The corrected draft comes after the cancel: the job card can have only one live invoice.
  const correctedId = isIssuedInvoice(d) && reissue ? reissue() : null;
  if (d.type === "invoice" && d.status === "draft" && d.reissue_of) {
    // A corrected draft: the money held for it becomes the customer's ordinary credit again, and its job card stays
    // invoiced (the invoice it corrected was issued; billing again is a new invoice).
    db.run("UPDATE documents SET held_fils = 0 WHERE id = ?", [d.id]);
  } else if (d.type === "invoice" && d.status === "draft" && d.source_id) {
    // The job card a draft invoice was made from can be invoiced again. (An issued one's stays invoiced: its credit note
    // put the parts back while the job card still holds them, so invoicing the job card again would take nothing.)
    db.run("UPDATE documents SET status = 'completed', updated_at = ? WHERE id = ? AND type = 'jobcard' AND status = 'converted'", [t, d.source_id]);
  }
  // The client's signing link stops working.
  if (d.type === "estimate") db.run("UPDATE estimate_links SET voided_at = ? WHERE document_id = ? AND voided_at IS NULL AND signed_at IS NULL", [t, d.id]);
  audit(db, {
    action: "document.cancel", entity: "document", entityId: d.id, userId: user.id,
    after: { number: d.number, from: d.status, remark: input.remark, kept: keep.length, returned, ...(creditNoteId ? { creditNoteId } : {}), ...(refundId ? { refundId } : {}), ...(correctedId ? { correctedId } : {}) },
  });
  return correctedId;
}
