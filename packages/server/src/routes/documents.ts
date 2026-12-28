import { refuseArchived } from "../archive";
import type { FastifyInstance } from "fastify";
import {
  type ApprovalInput, approvalSchema, can, cancelSchema, CONVERTS_TO, refundSchema, docAction, estimateApprovalSchema, estimateSignSchema, jobStepSchema, type JobStep, creditNoteSchema, DOC_STATUSES, DOC_TYPES, docTotals, type DocType, documentCreateSchema, documentUpdateSchema, dubaiDate, dueDate, formatDay, timeForDay, formatAED, formatDocNumber, formatNumberOf, issueSchema, type LineCondition, type LineInput, lineSchema, lineTotals, paymentSchema, prefixOf, promoShares, type PromoTerms, discountSchema, discountPct, needsConfirmation, warrantyUntil,
} from "@ffgp/shared";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { assertCancellable, cancelCheck, cancelDocument, linkedCancelled, refuseCancelled } from "../cancel";
import { phoneHas, phoneSearch } from "../phones";
import { listLimit, page } from "../paging";
import { plateHas, plateSearch } from "../search";
import { checkNotLocked } from "../books/journals";
import { LoginThrottle, requireAction, sessionUser, userById, verifyPassword, type SessionUser } from "../auth";
import { newId, now, type Db } from "../db";
import { badRequest, conflict, forbidden, HttpError, notFound, tooManyRequests } from "../errors";
import { recomputeInvoiceMoney, releaseOverpayment } from "../invoice-money";
import { availableCreditFils, availableOf, creditNoteRefundFils, creditNoteRefundRows, customerBalance, heldCreditFils, invoiceCancelRefunds, type RefundRow } from "../ledger";
import { transferCredit } from "../credit-transfers";
import { recordReceipt, settleHeldCredit } from "./receipts";
import { checkStockAvailable, checkStockDifference, costTakenFor, documentCost, kitParts, kitPartsOf, postMovement, reconcileDocumentStock, stockDifference, unchargedPurchases } from "../stock";
import { chainOf, checkLineUnits, lineUnits, returnUnits } from "../units";
import { reserveNumber, takeNumber, type NumberSource, type Reserved } from "../numbering";
import { getSettings } from "../settings";
import { garage, garageOut } from "./setup";
import { codeProblem, findCode } from "../promo/codes";

interface DocRow {
  id: string; type: DocType; seq: number; number: string; status: string; customer_id: string; vehicle_id: string | null;
  odometer: number | null; notes: string | null; source_id: string | null; issued_at: string | null; net_fils: number;
  vat_fils: number; gross_fils: number; paid_fils: number; created_by: string | null; created_at: string; updated_at: string;
  prices_include_vat: number; credited_fils: number; due_date: string | null; lpo_number: string | null; reason: string | null;
  driver_name: string | null; driver_phone: string | null;
  promo_code: string | null; promo_kind: "percent" | "amount" | null; promo_value: number | null; promo_applies: "all" | "labour" | "parts" | null;
  promo_discount_fils: number; promo_override_by: string | null;
  discount_kind: "percent" | "amount" | null; discount_value: number | null; discount_confirmed_by: string | null; discount_confirmed_at: string | null;
  discount_remark: string | null; discount_confirmed_pct: number | null;
  /** An estimate for a job card; its version (EST-00012-1 is 1); the client's approval as recorded. */
  for_job_id: string | null; revision: number; approved_at: string | null; approved_via: string | null; approved_by_name: string | null;
  approval_note: string | null; approval_recorded_by: string | null; series: string;
  /** A job card's last QC: passed or failed, by whom, when, why. */
  qc_result: "passed" | "failed" | null; qc_by: string | null; qc_at: string | null; qc_note: string | null;
  /** Dates the garage chose (YYYY-MM-DD): the document's own date (a draft invoice's is blank until issued), a job card's promised date, an estimate's valid-until. */
  doc_date: string | null; promised_date: string | null; valid_until: string | null;
  /** Cancelled (not deleted): when, by whom, why, and from which status. A cancelled document is read-only. */
  cancelled_at: string | null; cancelled_by: string | null; cancel_remark: string | null; cancelled_from: string | null;
  /** A corrected draft: the cancelled invoice it corrects, and the money held for it (put against it when issued). */
  reissue_of: string | null; held_fils: number;
}
interface LineRow {
  id: string; position: number; kind: string; description: string; qty: number; unit_price_fils: number;
  discount_pct: number; net_fils: number; vat_fils: number; gross_fils: number; part_id: string | null; supplied_by: string;
  promo_fils?: number; details?: string | null; unit?: string | null; condition: LineCondition; declined: number;
  po_condition?: LineCondition | null; po_warranty_days?: number | null; po_purchased_on?: string | null;
  po_line_id: string | null; part_no?: string | null; part_stocked?: number | null; part_on_hand?: number | null; part_unit?: string | null; po_qty?: number | null; po_received?: number | null; po_number?: string | null;
  po_id?: string | null; po_status?: string | null; po_supplier_id?: string | null; po_requested_at?: string | null; po_ordered_at?: string | null; unit_ids_json?: string; part_tracking?: string | null; part_is_kit?: number | null; kit_json?: string | null; no_return?: number;
}
const unitIdsOf = (l: { unit_ids_json?: string }) => JSON.parse(l.unit_ids_json || "[]") as string[];

/**
 * A job's part not yet with a vendor: on a request (no vendor), on an order not sent yet, or one that reached an order
 * after it was placed. The advisor sees "Requested" until the vendor has it.
 */
const awaitingVendor = (l: LineRow) =>
  !l.po_supplier_id || l.po_status === "draft" || (!!l.po_requested_at && !l.po_ordered_at && (l.po_received ?? 0) === 0);

/** Statuses a user may set by hand; the rest come from convert / issue / payments. */
const MANUAL_STATUSES: Record<DocType, readonly string[]> = {
  estimate: ["draft", "sent", "approved"],
  // A job card moves through its steps (Record approval, Start work, QC…), never by setting a status.
  jobcard: [],
  invoice: [],
  credit_note: [],
};

function linesEditable(doc: DocRow): boolean {
  if (doc.type === "credit_note" || doc.cancelled_at) return false;
  if (doc.type === "invoice") return doc.status === "draft";
  // An approved estimate is what the client agreed to: a change is a re-estimate (EST-00012-1).
  if (doc.type === "estimate") return doc.status === "draft" || doc.status === "sent";
  return doc.status !== "converted";
}

export type DocumentOut = (id: string, user: SessionUser) => unknown;

/** Who the client's signing page reads the estimate as: nobody signed in, so no costs. */
const NOBODY: SessionUser = { id: "", name: "", username: "", role: "", roleName: null, owner: false, perms: new Set(), maxDiscountPct: 0 };

/**
 * Before the document is looked up (so a refusal doesn't depend on whether it exists): the user may change some kind of
 * document. The route then checks the document's own type with `docAction`.
 */
function requireSomeDocEdit(user: SessionUser): void {
  if (!can(user, "jobs.edit") && !can(user, "invoices.edit")) throw forbidden();
}

/**
 * Whether the user may open documents of this type: its area's View. Invoices and credit notes also open from Customer
 * payments (receiving a payment lists the customer's invoices).
 */
function seesDocType(user: SessionUser, type: DocType): boolean {
  return can(user, docAction(type, "view")) || ((type === "invoice" || type === "credit_note") && can(user, "payments.view"));
}

function requireDocView(user: SessionUser, type: DocType): void {
  if (!seesDocType(user, type)) throw forbidden();
}

export function documentRoutes(
  app: FastifyInstance,
  db: Db,
  numbers?: NumberSource,
  auth: { throttle: LoginThrottle; clock: () => number } = { throttle: new LoginThrottle(), clock: Date.now },
): { full: DocumentOut } {
  const vatRate = () => garage(db)?.vat_rate_bp ?? 500;
  const blockStock = () => getSettings(db).inventory.belowZero === "block";

  /**
   * Discounts above the user's role maximum (Users & roles) need approval from the Owner or anyone whose own maximum
   * covers it, by username and password. A line that
   * was already on the document at the same position with the same or a bigger discount was approved before.
   * Returns what was approved (for the activity log), or null when nothing needed approving.
   */
  function checkDiscounts(user: SessionUser, docId: string | null, lines: LineInput[], approval: ApprovalInput | undefined) {
    if (user.owner) return null;
    const limit = user.maxDiscountPct;
    // Already approved: the very same line (same work or part, quantity and price) at the same place, with the
    // same or a smaller discount. Any other line over the limit, even in an approved line's place, needs approval.
    type Saved = { position: number; kind: string; description: string; qty: number; unit_price_fils: number; part_id: string | null; discount_pct: number };
    const before = docId
      ? new Map(db.all<Saved>("SELECT position, kind, description, qty, unit_price_fils, part_id, discount_pct FROM document_lines WHERE document_id = ?", [docId])
          .map((l) => [l.position, l]))
      : new Map<number, Saved>();
    const approvedBefore = (l: LineInput, i: number) => {
      const b = before.get(i);
      return !!b && b.kind === l.kind && b.description === l.description.trim() && b.qty === l.qty && b.unit_price_fils === l.unitPriceFils &&
        (b.part_id ?? null) === (l.partId ?? null) && b.discount_pct >= l.discountPct;
    };
    const over = lines.filter((l, i) => l.discountPct > limit && !approvedBefore(l, i));
    if (!over.length) return null;
    const max = Math.max(...over.map((l) => l.discountPct));
    const approvedBy = approvalBy(approval, (u) => u.owner || u.maxDiscountPct >= max,
      () => new HttpError(403, `A discount over ${limit}% needs approval from someone allowed to give ${max}%`, "discount_approval"));
    return { approvedBy, lines: over.map((l) => ({ description: l.description, discountPct: l.discountPct })) };
  }

  /**
   * An approver's username and password typed on the spot (same lockout as signing in). Any active user qualifies when
   * `allowed` says so for their role as it stands now. Returns their name, or throws `refuse()` when missing, wrong
   * or not allowed.
   */
  function approvalBy(
    approval: ApprovalInput | undefined, allowed: (u: SessionUser) => boolean, refuse: () => HttpError,
    notAllowed: (name: string) => string = (name) => `${name} isn't allowed to approve this`,
  ): string {
    if (!approval) throw refuse();
    const locked = auth.throttle.lockedMinutes(approval.username, auth.clock());
    if (locked) throw tooManyRequests(`Too many wrong passwords. This login is locked — try again in ${locked} minute${locked === 1 ? "" : "s"}.`);
    const row = db.get<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE username = ? AND active = 1", [approval.username]);
    if (!row || !verifyPassword(approval.password, row.password_hash)) {
      auth.throttle.failed(approval.username, auth.clock());
      throw refuse();
    }
    auth.throttle.succeeded(approval.username);
    const approver = userById(db, row.id);
    if (!approver) throw refuse();
    // The password was right, so say what's wrong: this person can't approve it (the box still reopens).
    if (!allowed(approver)) throw new HttpError(403, notAllowed(approver.name), "not_allowed_approval");
    return approver.name;
  }

  interface CreditCustomer { credit_allowed: number; credit_limit_fils: number; terms_days: number | null; lpo_required: number }
  const creditCustomer = (id: string) =>
    db.get<CreditCustomer>("SELECT credit_allowed, credit_limit_fils, terms_days, lpo_required FROM customers WHERE id = ?", [id]);

  /**
   * Settings → Customers & credit: adding `addFils` to the customer's balance over their credit limit (0 = none)
   * warns, is refused, or needs approval. Anyone with the credit-override right passes themselves. Returns the warning to show and who
   * approved, if anyone.
   */
  function checkCreditLimit(user: SessionUser, customerId: string, addFils: number, approval: ApprovalInput | undefined): { warning?: string; approvedBy?: string } {
    const c = creditCustomer(customerId);
    if (!c || c.credit_limit_fils <= 0) return {};
    const over = customerBalance(db, customerId).balanceFils + addFils - c.credit_limit_fils;
    if (over <= 0) return {};
    const message = `Over the credit limit by ${formatAED(over)}`;
    const rule = getSettings(db).credit.overLimit;
    if (rule === "warn") return { warning: message };
    if (rule === "block") throw new HttpError(409, message, "over_limit");
    if (can(user, "credit.override")) return { warning: message };
    return {
      approvedBy: approvalBy(approval, (u) => can(u, "credit.override"), () => new HttpError(403, `${message}. Someone allowed to approve it needs to.`, "credit_approval"),
        // Named, so an approver let in for something else on the same document (moving credit) knows what's still missing.
        (n) => `${n} isn't allowed to approve going over the credit limit (${message})`),
    };
  }

  function logApproval(user: SessionUser, docId: string, approved: ReturnType<typeof checkDiscounts>): void {
    if (!approved) return;
    const number = getDoc(docId)?.number ?? null;
    audit(db, { action: "discount.approve", entity: "document", entityId: docId, after: { document: number, ...approved }, userId: user.id });
  }
  const getDoc = (id: string) => db.get<DocRow>("SELECT * FROM documents WHERE id = ?", [id]);

  function nextNumber(type: DocType, reserved: Reserved | null): { series: string; seq: number; number: string } {
    const { series, seq } = takeNumber(db, type, reserved, numbers);
    return { series, seq, number: formatDocNumber(type, seq, series, prefixOf(getSettings(db), type)) };
  }

  /**
   * The server owns each line's link to its purchase-order line: a link the client sends is kept only if it is
   * one of this job's own, live PO lines; a link the client didn't know about (requested on another PC) is
   * carried over to the matching line rather than lost.
   */
  function resolvePoLinks(docId: string, lines: LineInput[]): LineInput[] {
    const doc = getDoc(docId);
    const jobs = [docId, doc?.source_id ?? docId];
    const valid = (poLineId: string) =>
      !!db.get(
        `SELECT 1 FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
         WHERE pl.id = ? AND pl.job_document_id IN (?, ?) AND po.status <> 'cancelled'`,
        [poLineId, ...jobs],
      );
    const out = lines.map((l) => ({ ...l, poLineId: l.kind === "part" && l.suppliedBy === "garage" && l.poLineId && valid(l.poLineId) ? l.poLineId : null }));
    const existing = db.all<{ po_line_id: string; part_id: string | null; description: string; po_condition: string }>(
      `SELECT dl.po_line_id, dl.part_id, dl.description, pl.condition AS po_condition FROM document_lines dl JOIN po_lines pl ON pl.id = dl.po_line_id
       WHERE dl.document_id = ? ORDER BY dl.position`,
      [docId],
    );
    for (const old of existing) {
      if (out.some((l) => l.poLineId === old.po_line_id) || !valid(old.po_line_id)) continue;
      // A used purchase only onto a line that may be used; an ordinary order never onto a line sent as used.
      const fits = (l: LineInput) => (old.po_condition === "used" ? l.condition !== "new" && !l.partId : l.condition !== "used");
      const match = out.find((l) => l.kind === "part" && l.suppliedBy === "garage" && !l.poLineId && fits(l) &&
        (old.part_id ? l.partId === old.part_id : l.description.trim() === old.description));
      if (match) match.poLineId = old.po_line_id;
    }
    return out;
  }

  /**
   * A line's description and unit as they'll be stored: what was sent, or (left out by an older screen) what the
   * line at the same position had, if it is the same line (kind and title). Part lines have no description. Its
   * condition the same way; a line linked to a used purchase is always used (and so has no part of its own).
   */
  function keepDetails<T extends LineInput>(docId: string, lines: T[]): (T & { condition: LineCondition })[] {
    const old = db.all<{ position: number; kind: string; description: string; details: string | null; unit: string | null; condition: LineCondition }>(
      "SELECT position, kind, description, details, unit, condition FROM document_lines WHERE document_id = ?", [docId],
    );
    const same = (o: (typeof old)[number], l: T) => o.kind === l.kind && o.description.trim() === l.description.trim();
    return lines.map((l, i) => {
      // In its place, else moved: the only line with its text (an older screen adding or removing a line above it).
      const moved = old.filter((o) => same(o, l));
      const was = old.find((o) => o.position === i && same(o, l)) ?? (moved.length === 1 && lines.filter((n) => same(moved[0]!, n)).length === 1 ? moved[0] : undefined);
      const details = l.details !== undefined ? l.details : was?.details ?? null;
      const bought = !!l.poLineId && db.get<{ condition: string }>("SELECT condition FROM po_lines WHERE id = ?", [l.poLineId])?.condition === "used";
      const kept = l.condition ?? (l.partId || l.suppliedBy !== "garage" ? "new" : was?.condition ?? "new");
      const condition: LineCondition = l.kind === "part" && (bought || kept === "used") ? "used" : "new";
      return {
        ...l, details: l.kind === "part" ? null : details, unit: l.unit !== undefined ? l.unit : was?.unit ?? null, condition,
        ...(condition === "used" ? { partId: null, unitIds: [] } : {}),
      };
    });
  }

  /** What's spread over the lines: the promo code, else the overall discount, else nothing. */
  function discountTerms(d: DocRow): PromoTerms | null {
    if (d.promo_code && d.promo_kind && d.promo_value !== null && d.promo_applies) return { kind: d.promo_kind, value: d.promo_value, appliesTo: d.promo_applies };
    if (d.discount_kind && d.discount_value !== null) return { kind: d.discount_kind, value: d.discount_value, appliesTo: "all" };
    return null;
  }

  /** A discount's share of the bill (after line discounts; Fleet Fix parts aren't charged) and the garage's limit. */
  function discountShare(d: DocRow, lines: LineInput[], terms: PromoTerms) {
    const charged = lines.map((l) => (l.suppliedBy === "fleetfix" ? { ...l, unitPriceFils: 0, discountPct: 0 } : l));
    const s = promoShares(charged, terms, !!d.prices_include_vat);
    // A percentage is what was typed: rounding to whole fils on a small bill must not push it past the limit.
    const pct = terms.kind === "percent" ? terms.value : discountPct(s.discountFils, s.baseFils);
    return { discountFils: s.discountFils, pct, limit: getSettings(db).pricing.discountConfirmAbovePct };
  }

  /** The overall discount as the screens see it; not applied while a promo code is on the document. */
  function discountInfo(d: DocRow) {
    if (!d.discount_kind || d.discount_value === null) return null;
    const applied = !d.promo_code;
    const { discountFils, pct, limit } = discountShare(d, currentLines(d.id), { kind: d.discount_kind, value: d.discount_value, appliesTo: "all" });
    const confirmedBy = d.discount_confirmed_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [d.discount_confirmed_by])?.name ?? null : null;
    return {
      kind: d.discount_kind, value: d.discount_value, discountFils: applied ? discountFils : 0, pct: applied ? pct : 0, applied,
      confirmedBy, confirmedAt: d.discount_confirmed_at, remark: d.discount_remark,
      // A confirmation covers up to the share that was confirmed.
      needsConfirmation: applied && needsConfirmation(pct, limit) && !(d.discount_confirmed_at && pct <= (d.discount_confirmed_pct ?? 0)),
    };
  }

  /** Replaces a document's lines. A job card's stock follows its lines straight away. */
  /** A line as written: a kit line copied from another document keeps the parts its kit had there (kitJson). */
  type LineWrite = LineInput & { kitJson?: string | null; declined?: boolean };
  function writeLines(docId: string, input: LineWrite[], userId: string, opts: { block?: boolean } = {}): void {
    for (const l of input) if (l.partId && !db.get("SELECT 1 FROM parts WHERE id = ?", [l.partId])) throw badRequest("Part not found");
    const doc = getDoc(docId);
    // Estimates never fit anything; on other documents the tyres and batteries named must be free for this work.
    const withUnits = doc?.type === "estimate" ? input.map((l) => ({ ...l, unitIds: [] })) : input;
    checkLineUnits(db, chainOf(db, docId), withUnits);
    // A kit line keeps the kit's parts as they are now (or as on the line it was copied from), so a later change
    // to the kit never changes what this document took or cost.
    const kitJsons = withUnits.map((l) => {
      if (!l.partId || !db.get<{ is_kit: number }>("SELECT is_kit FROM parts WHERE id = ?", [l.partId])?.is_kit) return l.kitJson ?? null;
      return l.kitJson ?? JSON.stringify(kitParts(db, l.partId));
    });
    const lines = keepDetails(docId, resolvePoLinks(docId, withUnits));
    db.run("DELETE FROM document_lines WHERE document_id = ?", [docId]);
    const rate = vatRate();
    // Fixed when the document was created, so changing the Tax setting never changes a document's totals.
    const includeVat = !!doc?.prices_include_vat;
    // Parts Fleet Fix supplies are never charged to the customer.
    // A line the client declined stays listed with its price, but counts nothing.
    const charged = lines.map((l, i) => (l.suppliedBy === "fleetfix" || input[i]!.declined ? { ...l, unitPriceFils: 0, discountPct: 0 } : l));
    // A promo code on the document: its discount spread over the lines it applies to, before VAT.
    // Or the document's overall discount, spread the same way over every line (a promo code wins if both arrived).
    const terms = doc ? discountTerms(doc) : null;
    const promo = terms ? promoShares(charged, terms, includeVat) : null;
    let net = 0, vat = 0, gross = 0;
    charged.forEach((base, i) => {
      const line = { ...base, promoFils: promo?.shares[i] ?? 0 };
      const t = lineTotals(line, rate, includeVat);
      net += t.netFils; vat += t.vatFils; gross += t.grossFils;
      db.run(
        `INSERT INTO document_lines (id, document_id, position, kind, description, qty, unit_price_fils, discount_pct, net_fils, vat_fils, gross_fils,
           part_id, supplied_by, po_line_id, promo_fils, unit_ids_json, kit_json, details, unit, condition, declined)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId(), docId, i, line.kind, line.description, line.qty, input[i]!.declined ? lines[i]!.unitPriceFils : line.unitPriceFils,
          input[i]!.declined ? lines[i]!.discountPct : line.discountPct, t.netFils, t.vatFils, t.grossFils,
          line.partId ?? null, line.suppliedBy, line.poLineId ?? null, line.promoFils, JSON.stringify(line.unitIds ?? []),
          line.condition === "used" ? null : kitJsons[i] ?? null, line.details ?? null, line.unit ?? null, line.condition, input[i]!.declined ? 1 : 0,
        ],
      );
    });
    db.run("UPDATE documents SET net_fils = ?, vat_fils = ?, gross_fils = ?, promo_discount_fils = ?, updated_at = ? WHERE id = ?", [
      net, vat, gross, promo?.discountFils ?? 0, now(), docId,
    ]);
    if (getDoc(docId)?.type === "jobcard") reconcileDocumentStock(db, docId, userId, { block: opts.block ?? blockStock() });
  }

  function checkVehicle(customerId: string, vehicleId: string | null | undefined, current?: { vehicleId: string | null }): void {
    if (!db.get("SELECT 1 FROM customers WHERE id = ?", [customerId])) throw notFound("Customer not found");
    // A document keeps the vehicle it already has, even once the vehicle has a new owner (the document stays with the old one).
    const unchanged = current !== undefined && vehicleId === current.vehicleId;
    if (vehicleId && !unchanged && !db.get("SELECT 1 FROM vehicles WHERE id = ? AND customer_id = ?", [vehicleId, customerId])) {
      throw badRequest("That vehicle doesn't belong to this customer");
    }
    // A document already on an archived customer or vehicle keeps it; a new one, or moving one onto an archived vehicle, is refused.
    if (!current) refuseArchived(db, customerId, vehicleId);
    else if (vehicleId !== current.vehicleId) refuseArchived(db, null, vehicleId);
  }

  function insertDoc(
    user: SessionUser,
    d: {
      type: DocType; customerId: string; vehicleId: string | null; odometer: number | null; notes: string | null; sourceId: string | null;
      pricesIncludeVat: boolean; status?: string;
      /** Left out: today for a job card or estimate, blank (the day it's issued) for an invoice. */
      docDate?: string | null; promisedDate?: string | null; validUntil?: string | null;
      /** A corrected draft: the invoice it corrects and the money held for it (set before its lines, which see that chain). */
      reissueOf?: string; heldFils?: number;
    },
    lines: LineInput[],
    reserved: Reserved | null,
  ): string {
    const id = newId();
    const { series, seq, number } = nextNumber(d.type, reserved);
    const t = now();
    const docDate = d.docDate !== undefined && d.docDate !== null ? d.docDate : d.type === "invoice" ? null : dubaiDate(t);
    checkDates(d.type, docDate, d.promisedDate ?? null, d.validUntil ?? null);
    db.run(
      `INSERT INTO documents (id, type, series, seq, number, status, customer_id, vehicle_id, odometer, notes, source_id, prices_include_vat,
         created_by, created_at, updated_at, doc_date, promised_date, valid_until, reissue_of, held_fils)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, d.type, series, seq, number, d.status ?? DOC_STATUSES[d.type][0], d.customerId, d.vehicleId, d.odometer, d.notes, d.sourceId, d.pricesIncludeVat ? 1 : 0, user.id, t, t,
        docDate, d.type === "jobcard" ? d.promisedDate ?? null : null, d.type === "estimate" ? d.validUntil ?? null : null, d.reissueOf ?? null, d.heldFils ?? 0],
    );
    writeLines(id, lines, user.id);
    if (d.vehicleId && d.odometer) {
      db.run("UPDATE vehicles SET odometer = MAX(COALESCE(odometer, 0), ?), updated_at = ? WHERE id = ?", [d.odometer, t, d.vehicleId]);
    }
    return id;
  }

  /**
   * The dates on a document hang together: a job card isn't promised before it came in, an estimate isn't valid until
   * before its date, and an invoice's date (it will go into the books) isn't in the future or a locked period.
   */
  function checkDates(type: DocType, docDate: string | null, promised: string | null, validUntil: string | null): void {
    if (type === "jobcard" && promised && docDate && promised < docDate) throw badRequest("The promised date can't be before the date in");
    if (type === "estimate" && validUntil && docDate && validUntil < docDate) throw badRequest("Valid until can't be before the estimate date");
    if (type === "invoice" && docDate) checkInvoiceDay(docDate);
  }

  /**
   * An invoice dated out of step with the invoices numbered around it (allowed: the garage may be catching up on
   * paperwork, but the tax invoices' numbers should follow their dates). Null when in order.
   */
  function outOfOrder(d: DocRow, day: string): string | null {
    const later = db.get<{ number: string; doc_date: string }>(
      `SELECT number, doc_date FROM documents WHERE type = ? AND series = ? AND seq < ? AND status <> 'draft' AND doc_date > ?
       ORDER BY doc_date DESC LIMIT 1`,
      [d.type, d.series, d.seq, day],
    );
    if (later) return `${later.number} has an earlier number but is dated ${formatDay(later.doc_date)}: the numbers and dates are out of order.`;
    const earlier = db.get<{ number: string; doc_date: string }>(
      `SELECT number, doc_date FROM documents WHERE type = ? AND series = ? AND seq > ? AND status <> 'draft' AND doc_date < ?
       ORDER BY doc_date LIMIT 1`,
      [d.type, d.series, d.seq, day],
    );
    if (earlier) return `${earlier.number} has a later number but is dated ${formatDay(earlier.doc_date)}: the numbers and dates are out of order.`;
    return null;
  }

  /** A day an invoice or credit note goes into the books: today or before, and not in a locked month or filed VAT period. */
  function checkInvoiceDay(day: string): void {
    if (day > dubaiDate(now())) throw badRequest("The date can't be in the future");
    checkNotLocked(db, day);
  }

  /** A bought used line's purchase date and warranty (no seller, no cost: every role sees these). */
  function usedWarranty(l: LineRow) {
    const purchasedOn = l.condition === "used" && l.po_condition === "used" ? l.po_purchased_on ?? null : null;
    const warrantyDays = purchasedOn === null ? null : l.po_warranty_days ?? null;
    return { purchasedOn, warrantyDays, warrantyUntil: purchasedOn === null ? null : warrantyUntil(purchasedOn, warrantyDays) };
  }

  /** A cancelled document's when, who and why; null when it isn't cancelled. */
  const cancelledOf = (d: DocRow, byName?: string | null) =>
    d.cancelled_at
      ? { at: d.cancelled_at, byName: byName !== undefined ? byName : d.cancelled_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [d.cancelled_by])?.name ?? null : null, remark: d.cancel_remark ?? "" }
      : null;

  /** How an estimate was approved, as recorded; null when it isn't. */
  /** The credit note a cancelled invoice was credited by: the one made at the moment it was cancelled; null when none was needed. */
  const cancelledByOf = (d: DocRow) => {
    if (d.type !== "invoice" || !d.cancelled_at) return null;
    const cn = db.get<{ number: string }>(
      "SELECT number FROM documents WHERE source_id = ? AND type = 'credit_note' AND created_at = ? ORDER BY seq LIMIT 1", [d.id, d.cancelled_at],
    );
    return cn ? { creditNote: cn.number } : null;
  };

  function approvalOf(d: DocRow) {
    if (!d.approved_at) return null;
    const recordedBy = d.approval_recorded_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [d.approval_recorded_by])?.name ?? null : null;
    return { at: d.approved_at, via: d.approved_via, byName: d.approved_by_name, note: d.approval_note, recordedBy };
  }

  /**
   * An estimate's job card and earlier versions, with the vendors' prices on its part lines (for those who see
   * costs); a job card's estimate.
   */
  function estimateView(d: DocRow, showCost: boolean) {
    if (d.type === "jobcard") {
      const e = jobEstimate(d);
      return { doc: { estimate: e ? { id: e.id, number: e.number, status: e.status, approval: approvalOf(e) } : null }, line: () => ({}) };
    }
    if (d.type !== "estimate") return { doc: {}, line: () => ({}) };
    const job = estimateJob(d);
    const versions = db.all<{ revision: number; number: string; snapshot_json: string; created_at: string }>(
      "SELECT revision, number, snapshot_json, created_at FROM document_versions WHERE document_id = ? ORDER BY revision", [d.id],
    ).map((v) => {
      const a = (JSON.parse(v.snapshot_json) as { approval?: { via: string; at: string } | null }).approval ?? null;
      return { revision: v.revision, number: v.number, createdAt: v.created_at, approvedVia: a?.via ?? null, approvedAt: a?.at ?? null };
    });
    // Vendors' prices for the same part on the job card's requests (matched by its text).
    const prices = showCost && job
      ? db.all<{ description: string; name: string; unit_cost_fils: number }>(
        `SELECT pl.description, s.name, p.unit_cost_fils FROM po_lines pl JOIN po_quote_prices p ON p.po_line_id = pl.id
         JOIN po_quotes q ON q.id = p.quote_id JOIN suppliers s ON s.id = q.supplier_id
         WHERE pl.job_document_id = ? AND p.unit_cost_fils IS NOT NULL ORDER BY q.created_at, q.rowid`, [job.id],
      )
      : [];
    return {
      doc: { forJob: d.for_job_id && job ? { id: job.id, number: job.number } : null, versions },
      line: (l: LineRow) => (showCost && job && l.kind === "part"
        ? { vendorPrices: prices.filter((p) => p.description.trim().toLowerCase() === l.description.trim().toLowerCase()).map((p) => ({ name: p.name, unitCostFils: p.unit_cost_fils })) }
        : {}),
    };
  }

  /**
   * An issued credit note: what can still be refunded against it, and the refunds so far (the cancel window's too). A
   * cancelled invoice: the refunds made for it since it was cancelled.
   */
  function creditNoteRefunds(d: DocRow) {
    const out = (rows: RefundRow[]) => rows.map((r) => ({ id: r.id, number: r.number, amountFils: r.amount_fils, method: r.method }));
    if (d.type === "invoice" && d.cancelled_at) return { refunds: out(invoiceCancelRefunds(db, d.id)) };
    if (d.type !== "credit_note" || d.status !== "issued") return {};
    return { refundableFils: creditNoteRefundFils(db, d.id)?.refundableFils ?? 0, refunds: out(creditNoteRefundRows(db, d.id)) };
  }

  function full(id: string, user: SessionUser) {
    const d = getDoc(id);
    if (!d) throw notFound("Document not found");
    const lines = db.all<LineRow>(
      `SELECT dl.*, p.part_no, p.stocked AS part_stocked, p.tracking AS part_tracking, p.is_kit AS part_is_kit, p.on_hand AS part_on_hand, p.unit AS part_unit, pl.qty AS po_qty, pl.received_qty AS po_received, po.number AS po_number, po.id AS po_id, po.status AS po_status, po.supplier_id AS po_supplier_id, pl.requested_at AS po_requested_at, pl.ordered_at AS po_ordered_at,
         pl.condition AS po_condition, pl.warranty_days AS po_warranty_days,
         (SELECT MAX(g.supplier_invoice_date) FROM goods_receipt_lines gl JOIN goods_receipts g ON g.id = gl.receipt_id WHERE gl.po_line_id = pl.id) AS po_purchased_on
       FROM document_lines dl
       LEFT JOIN parts p ON p.id = dl.part_id
       LEFT JOIN po_lines pl ON pl.id = dl.po_line_id
       LEFT JOIN purchase_orders po ON po.id = pl.po_id
       WHERE dl.document_id = ? ORDER BY dl.position`,
      [id],
    );
    const cost = can(user, "costs.view") ? documentCost(db, id) : null;
    // Payments on this invoice: its receipt allocations (an undone allocation shows as a negative line).
    const payments = db.all<{ id: string; amount_fils: number; method: string; reference: string | null; paid_at: string; created_by_name: string | null; receipt_number: string; receipt_id: string }>(
      `SELECT a.id, a.amount_fils, r.method, r.reference, r.received_at AS paid_at, r.number AS receipt_number, r.id AS receipt_id, u.name AS created_by_name
       FROM receipt_allocations a JOIN receipts r ON r.id = a.receipt_id LEFT JOIN users u ON u.id = a.created_by
       WHERE a.document_id = ? ORDER BY r.received_at, a.created_at, a.rowid`,
      [id],
    );
    const customer = db.get<Record<string, unknown>>(
      "SELECT id, kind, name, phone, email, trn, address FROM customers WHERE id = ?",
      [d.customer_id],
    );
    const vehicle = d.vehicle_id
      ? db.get<Record<string, unknown>>("SELECT id, plate, make, model, year, vin, colour, odometer FROM vehicles WHERE id = ?", [d.vehicle_id])
      : null;
    const source = d.source_id
      ? db.get<{ id: string; number: string; type: string; issuedAt: string | null }>("SELECT id, number, type, issued_at AS issuedAt FROM documents WHERE id = ?", [d.source_id])
      : null;
    // What was made from it (a cancelled one freed it for another). A job card still Converted whose invoice was
    // cancelled once issued (credited, the job stays invoiced) shows that invoice.
    const derived = db.get<{ id: string; number: string; type: string }>("SELECT id, number, type FROM documents WHERE source_id = ? AND type <> 'credit_note' AND cancelled_at IS NULL", [id])
      ?? (d.type === "jobcard" && d.status === "converted"
        ? db.get<{ id: string; number: string; type: string }>("SELECT id, number, type FROM documents WHERE source_id = ? AND type = 'invoice' ORDER BY created_at DESC, rowid DESC LIMIT 1", [id])
        : undefined)
      ?? null;
    const creditNotes = d.type === "invoice"
      ? db.all<{ id: string; number: string; gross_fils: number }>("SELECT id, number, gross_fils FROM documents WHERE source_id = ? AND type = 'credit_note' ORDER BY seq", [id])
          .map((c) => ({ id: c.id, number: c.number, grossFils: c.gross_fils }))
      : [];
    const createdBy = d.created_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [d.created_by])?.name ?? null : null;
    const est = estimateView(d, can(user, "costs.view"));
    // Cancel and re-issue: the invoice a corrected one corrects (its customer, to warn when the draft's has changed), and
    // the corrected one an invoice was re-issued as.
    const reissueOf = d.reissue_of
      ? db.get<{ id: string; number: string; customerId: string; customerName: string }>(
        "SELECT o.id, o.number, o.customer_id AS customerId, c.name AS customerName FROM documents o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?", [d.reissue_of],
      ) ?? null
      : null;
    // A live corrected invoice before a cancelled one (a cancelled corrected draft is said to be cancelled).
    const reissued = d.type === "invoice"
      ? db.get<{ id: string; number: string; cancelled: number }>(
        "SELECT id, number, cancelled_at IS NOT NULL AS cancelled FROM documents WHERE reissue_of = ? ORDER BY cancelled_at IS NOT NULL, created_at DESC, rowid DESC LIMIT 1", [id],
      )
      : undefined;
    const reissuedAs = reissued ? { id: reissued.id, number: reissued.number, cancelled: !!reissued.cancelled } : null;
    return {
      id: d.id, type: d.type, number: d.number, status: d.status, odometer: d.odometer, notes: d.notes,
      issuedAt: d.issued_at, createdAt: d.created_at, updatedAt: d.updated_at, createdBy,
      docDate: d.doc_date, promisedDate: d.promised_date, validUntil: d.valid_until,
      editable: linesEditable(d),
      cancelled: cancelledOf(d), cancelledBy: cancelledByOf(d), linkedCancelled: linkedCancelled(db, d.id),
      pricesIncludeVat: !!d.prices_include_vat,
      dueDate: d.due_date, lpoNumber: d.lpo_number, reason: d.reason,
      driverName: d.driver_name, driverPhone: d.driver_phone,
      creditedFils: d.credited_fils,
      owedFils: d.type === "invoice" && d.status !== "draft" ? d.gross_fils - d.credited_fils - d.paid_fils : 0,
      customerBalanceFils: customerBalance(db, d.customer_id).balanceFils,
      printCount: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_prints WHERE document_id = ?", [id])!.n,
      customer, vehicle, source, derived, creditNotes, ...creditNoteRefunds(d),
      reissueOf, reissuedAs, heldFils: d.held_fils,
      // A cancelled invoice whose corrected draft was cancelled: it can be re-issued again (by this user).
      canReissue: d.type === "invoice" && !!d.cancelled_at && can(user, "invoices.edit") && reissueRefusal(d) === null,
      // A corrected draft: what issuing it will take off the shelf (qty > 0) or put back (qty < 0).
      ...(d.type === "invoice" && d.status === "draft" && d.reissue_of && !d.cancelled_at ? { stockChanges: stockDifference(db, id) } : {}),
      revision: d.revision ?? 0,
      approval: d.approved_at ? { ...approvalOf(d)!, signature: signatureOf(d) } : null,
      ...signingLinkOf(d),
      qc: d.type === "jobcard" && d.qc_result
        ? { result: d.qc_result, at: d.qc_at, note: d.qc_note, by: d.qc_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [d.qc_by])?.name ?? null : null }
        : null,
      ...est.doc,
      lines: lines.map((l) => ({
        declined: !!l.declined, ...est.line(l),
        id: l.id, kind: l.kind, condition: l.condition, ...usedWarranty(l), description: l.description, details: l.details ?? null, unit: l.unit ?? null, qty: l.qty, unitPriceFils: l.unit_price_fils,
        discountPct: l.discount_pct, netFils: l.net_fils, vatFils: l.vat_fils, grossFils: l.gross_fils, promoFils: l.promo_fils ?? 0,
        partId: l.part_id, partNo: l.part_no ?? null,
        partStocked: l.part_id ? !!l.part_stocked : null, partOnHand: l.part_id ? l.part_on_hand ?? null : null, partUnit: l.part_unit ?? null, suppliedBy: l.supplied_by, poLineId: l.po_line_id,
        purchaseOrderId: l.po_id ?? null, purchaseOrderNumber: l.po_number ?? null,
        orderStatus: !l.po_line_id || l.po_status === "cancelled" ? null : (l.po_received ?? 0) >= (l.po_qty ?? 0) && (l.po_qty ?? 0) > 0 ? "received" : awaitingVendor(l) ? "requested" : "on_order",
        receivedQty: !l.po_line_id || l.po_status === "cancelled" ? null : l.po_received ?? 0,
        unitIds: unitIdsOf(l), units: lineUnits(db, l.unit_ids_json),
        partTracking: l.part_id && l.part_stocked ? l.part_tracking ?? "none" : "none", partIsKit: !!l.part_is_kit, noReturn: !!l.no_return,
        ...(cost ? { costFils: cost.lineCosts.get(l.id) ?? null } : {}),
      })),
      uncharged: unchargedPurchases(db, id).map(({ costFils, ...u }) => (cost ? { ...u, costFils } : u)),
      totals: { netFils: d.net_fils, vatFils: d.vat_fils, grossFils: d.gross_fils },
      promo: d.promo_code ? { code: d.promo_code, kind: d.promo_kind, value: d.promo_value, appliesTo: d.promo_applies, discountFils: d.promo_discount_fils } : null,
      discount: discountInfo(d),
      ...(cost
        ? { partsCostFils: cost.partsCostFils, marginFils: d.net_fils - cost.partsCostFils, costPending: cost.costPending, uncostedLines: cost.uncostedLines }
        : {}),
      paidFils: d.paid_fils,
      balanceFils: d.type === "invoice" ? d.gross_fils - d.credited_fils - d.paid_fils : 0,
      payments: payments.map((p) => ({
        id: p.id, amountFils: p.amount_fils, method: p.method, reference: p.reference, paidAt: p.paid_at, createdBy: p.created_by_name, receiptNumber: p.receipt_number,
        receiptId: p.receipt_id,
      })),
    };
  }

  app.get<{ Querystring: { type?: string; status?: string; q?: string; customerId?: string; vehicleId?: string; cancelled?: string; from?: string; to?: string; limit?: string } }>("/api/documents", async (req) => {
    const user = sessionUser(db, req);
    const { type, status, customerId, vehicleId } = req.query;
    if (type && !DOC_TYPES.includes(type as DocType)) throw badRequest("Unknown document type");
    // Cancelled records are out of open work unless a screen (a customer's file, a search) asks for them.
    const cancelled = req.query.cancelled ?? "hide";
    if (cancelled !== "hide" && cancelled !== "show") throw badRequest("cancelled is hide or show");
    // Only the types the user may open: asking for another is refused, and so is a role that opens none.
    const seen = DOC_TYPES.filter((t) => seesDocType(user, t));
    if (type ? !seen.includes(type as DocType) : !seen.length) throw forbidden();
    const q = req.query.q?.trim() || null;
    const limit = listLimit(req.query.limit);
    // The date the list shows: the document's own, else the day it was issued or made (in Dubai).
    const shown = "COALESCE(d.doc_date, date(COALESCE(d.issued_at, d.created_at), '+4 hours'))";
    const matching = `FROM documents d
       JOIN customers c ON c.id = d.customer_id LEFT JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN users cu ON cu.id = d.cancelled_by
       WHERE (:type IS NULL OR d.type = :type) AND (:status IS NULL OR d.status = :status)
         AND (:customer IS NULL OR d.customer_id = :customer) AND (:vehicle IS NULL OR d.vehicle_id = :vehicle)
         AND d.type IN (SELECT value FROM json_each(:seen)) AND (:showCancelled = 1 OR d.cancelled_at IS NULL)
         AND (:q IS NULL OR d.number LIKE :like OR c.name LIKE :like OR v.plate LIKE :like OR ${plateHas("v.plate")} OR c.phone LIKE :like OR ${phoneHas("c.phone")})
         AND (:from IS NULL OR ${shown} >= :from) AND (:to IS NULL OR ${shown} <= :to)`;
    const match = { type: type ?? null, status: status ?? null, customer: customerId ?? null, vehicle: vehicleId ?? null, seen: JSON.stringify(seen), showCancelled: cancelled === "show" ? 1 : 0, q, like: `%${q ?? ""}%`, digits: phoneSearch(q),
      plate: plateSearch(q), from: req.query.from || null, to: req.query.to || null };
    const { rows, more } = page(db.all<DocRow & { customer_name: string; plate: string | null; cancelled_by_name: string | null }>(
      `SELECT d.*, c.name AS customer_name, v.plate, cu.name AS cancelled_by_name ${matching}
       ORDER BY ${shown} DESC, d.created_at DESC, d.seq DESC LIMIT :limit`,
      { ...match, limit: limit + 1 },
    ), limit);
    // Everything that matches, not only the rows sent; cancelled ones don't count, and nobody owes a draft yet.
    const total = db.get<{ count: number; amountFils: number; balanceFils: number }>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(d.gross_fils), 0) AS amountFils,
         COALESCE(SUM(CASE WHEN d.type = 'invoice' AND d.status <> 'draft' THEN d.gross_fils - d.credited_fils - d.paid_fils ELSE 0 END), 0) AS balanceFils
       ${matching} AND d.cancelled_at IS NULL`,
      match,
    )!;
    return {
      total: { ...total }, more,
      documents: rows.map((d) => ({
        id: d.id, type: d.type, number: d.number, status: d.status, customerName: d.customer_name, plate: d.plate,
        grossFils: d.gross_fils, paidFils: d.paid_fils, balanceFils: d.type === "invoice" ? d.gross_fils - d.credited_fils - d.paid_fils : 0,
        createdAt: d.created_at, issuedAt: d.issued_at, dueDate: d.due_date, creditedFils: d.credited_fils, docDate: d.doc_date,
        cancelled: cancelledOf(d, d.cancelled_by_name),
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/documents/:id", async (req) => {
    const user = sessionUser(db, req);
    const d = getDoc(req.params.id);
    if (!d) throw notFound("Document not found");
    requireDocView(user, d.type as DocType);
    return { document: full(req.params.id, user) };
  });

  app.post("/api/documents", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const input = documentCreateSchema.parse(req.body);
    requireAction(user, docAction(input.type, "edit"));
    // Everything that can refuse the save runs before a number is taken (on a linked PC, from the cloud's series).
    checkVehicle(input.customerId, input.vehicleId);
    checkDates(input.type, input.docDate ?? (input.type === "invoice" ? null : dubaiDate(now())), input.promisedDate ?? null, input.validUntil ?? null);
    const approved = checkDiscounts(user, null, input.lines, input.approval);
    // A new job card is Open: it takes no stock until the client approves.
    const limit = input.type === "jobcard"
      ? checkCreditLimit(user, input.customerId, docTotals(input.lines, vatRate(), getSettings(db).tax.pricesIncludeVat).grossFils, input.approval)
      : {};
    const reserved = await reserveNumber(numbers, input.type);
    const id = db.tx(() => {
      checkVehicle(input.customerId, input.vehicleId);
      const docId = insertDoc(user, {
        type: input.type, customerId: input.customerId, vehicleId: input.vehicleId ?? null, odometer: input.odometer ?? null, notes: input.notes,
        sourceId: null, pricesIncludeVat: getSettings(db).tax.pricesIncludeVat,
        docDate: input.docDate, promisedDate: input.promisedDate, validUntil: input.validUntil,
      }, input.lines, reserved);
      if (input.driverName || input.driverPhone) {
        db.run("UPDATE documents SET driver_name = ?, driver_phone = ? WHERE id = ?", [input.driverName, input.driverPhone, docId]);
      }
      logApproval(user, docId, approved);
      if (limit.approvedBy) {
        const number = getDoc(docId)?.number ?? null;
        audit(db, { action: "credit.override", entity: "document", entityId: docId, after: { document: number, approvedBy: limit.approvedBy }, userId: user.id });
      }
      return docId;
    });
    return { document: full(id, user), ...(limit.warning ? { warning: limit.warning } : {}) };
  });

  app.patch<{ Params: { id: string } }>("/api/documents/:id", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const input = documentUpdateSchema.parse(req.body);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (input.baseUpdatedAt !== undefined && input.baseUpdatedAt !== d.updated_at) {
        throw conflict("This document was changed on another computer. Reload it to see the changes.");
      }
      const customerChanged = input.customerId !== undefined && input.customerId !== d.customer_id;
      const changesContent = customerChanged || input.lines !== undefined || input.vehicleId !== undefined || input.odometer !== undefined || input.notes !== undefined
        || input.lpoNumber !== undefined || input.driverName !== undefined || input.driverPhone !== undefined
        || input.docDate !== undefined || input.promisedDate !== undefined || input.validUntil !== undefined;
      if (changesContent && !linesEditable(d)) throw conflict(`${d.number} can no longer be edited`);
      if (input.status !== undefined && input.status !== d.status) {
        if (!MANUAL_STATUSES[d.type].includes(input.status)) throw badRequest("That status can't be set directly");
        if (d.status === "converted") throw conflict(`${d.number} has already been converted`);
      }
      if (customerChanged) {
        // An invoice made out to the wrong customer: only its corrected draft changes hands (its held money follows at
        // issue). The vehicle goes with it if it's the new customer's, else it is left off unless one of theirs is chosen.
        if (d.type !== "invoice" || !d.reissue_of) throw badRequest("Only a corrected invoice's customer can be changed");
        const to = input.customerId!;
        const vehicleId = input.vehicleId !== undefined ? input.vehicleId
          : d.vehicle_id && db.get("SELECT 1 FROM vehicles WHERE id = ? AND customer_id = ?", [d.vehicle_id, to]) ? d.vehicle_id : null;
        checkVehicle(to, vehicleId);
        db.run("UPDATE documents SET customer_id = ?, vehicle_id = ? WHERE id = ?", [to, vehicleId, d.id]);
        d.customer_id = to;
        d.vehicle_id = vehicleId;
      } else if (input.vehicleId !== undefined) checkVehicle(d.customer_id, input.vehicleId, { vehicleId: d.vehicle_id });
      // A job card's or estimate's own date can't be cleared; a draft invoice's can (it is then the day it's issued).
      const docDate = input.docDate !== undefined && (input.docDate !== null || d.type === "invoice") ? input.docDate : d.doc_date;
      const promised = d.type === "jobcard" && input.promisedDate !== undefined ? input.promisedDate : d.promised_date;
      const validUntil = d.type === "estimate" && input.validUntil !== undefined ? input.validUntil : d.valid_until;
      if (docDate !== d.doc_date || promised !== d.promised_date || validUntil !== d.valid_until) {
        checkDates(d.type, docDate, promised, validUntil);
        db.run("UPDATE documents SET doc_date = ?, promised_date = ?, valid_until = ? WHERE id = ?", [docDate, promised, validUntil, d.id]);
      }
      db.run(
        `UPDATE documents SET vehicle_id = ?, odometer = ?, notes = ?, lpo_number = ?, driver_name = ?, driver_phone = ?, status = ?,
           updated_at = ? WHERE id = ?`,
        [
          input.vehicleId !== undefined ? input.vehicleId : d.vehicle_id,
          input.odometer !== undefined ? input.odometer : d.odometer,
          input.notes !== undefined ? input.notes : d.notes,
          input.lpoNumber !== undefined ? input.lpoNumber : d.lpo_number,
          input.driverName !== undefined ? input.driverName : d.driver_name,
          input.driverPhone !== undefined ? input.driverPhone : d.driver_phone,
          input.status ?? d.status,
          now(),
          d.id,
        ],
      );
      if (input.lines) {
        const approved = checkDiscounts(user, d.id, input.lines, input.approval);
        writeLines(d.id, input.lines, user.id);
        logApproval(user, d.id, approved);
      }
      // Approved the old way (an older screen): recorded as set by hand, by whom, and written back to its job card.
      if (d.type === "estimate" && input.status === "approved" && d.status !== "approved") {
        recordApproval(getDoc(d.id)!, { via: "status", byName: null, at: now(), note: null }, user);
      }
    });
    return { document: full(req.params.id, user) };
  });

  app.put<{ Params: { id: string } }>("/api/documents/:id/lines", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const { lines, approval } = z.object({ lines: z.array(lineSchema).max(500), approval: approvalSchema.optional() }).parse(req.body);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (!linesEditable(d)) throw conflict(`${d.number} can no longer be edited`);
      const approved = checkDiscounts(user, d.id, lines, approval);
      writeLines(d.id, lines, user.id);
      logApproval(user, d.id, approved);
    });
    return { document: full(req.params.id, user) };
  });

  // ---- Estimates for job cards: one per job card, re-estimated in place (EST-00012-1), approval written back ----

  /**
   * A job card's estimate: the one made for it (or re-estimated for it), else the estimate it was converted from. One
   * made for it and cancelled is no longer its estimate (the job card is approved on its own, or a new one is made).
   */
  function jobEstimate(job: DocRow): DocRow | null {
    const made = db.get<DocRow>("SELECT * FROM documents WHERE for_job_id = ? AND type = 'estimate' AND cancelled_at IS NULL ORDER BY created_at, rowid LIMIT 1", [job.id]);
    if (made) return made;
    const from = job.source_id ? getDoc(job.source_id) : null;
    return from?.type === "estimate" ? from : null;
  }

  /** The job card an estimate is for: named, or the one it was converted into. */
  function estimateJob(e: DocRow): DocRow | null {
    if (e.for_job_id) return getDoc(e.for_job_id) ?? null;
    return db.get<DocRow>("SELECT * FROM documents WHERE source_id = ? AND type = 'jobcard'", [e.id]) ?? null;
  }

  /** Lines match by kind and text (in order, for repeats): line ids change on every save. */
  const lineKey = (l: { kind: string; description: string }) => `${l.kind}:${l.description.trim().toLowerCase()}`;

  /** A job card's lines as an estimate takes them: the work and its price, not its orders or fitted units. */
  const asEstimateLine = (l: LineWrite): LineWrite => ({ ...l, poLineId: null, unitIds: [], declined: false });

  /** The job card's lines not on the estimate yet, added to it. */
  function bringJobLines(e: DocRow, job: DocRow, userId: string) {
    const have = new Map<string, number>();
    const current = currentLines(e.id);
    for (const l of current) have.set(lineKey(l), (have.get(lineKey(l)) ?? 0) + 1);
    const missing = currentLines(job.id).filter((l) => {
      const n = have.get(lineKey(l)) ?? 0;
      if (n > 0) { have.set(lineKey(l), n - 1); return false; }
      return true;
    });
    if (missing.length) writeLines(e.id, [...current, ...missing.map(asEstimateLine)], userId);
  }

  /** Re-estimate: the version as it was is kept; the estimate becomes the next version (EST-00012-1), a draft again. */
  function revise(e: DocRow, user: SessionUser, forJob: DocRow | null) {
    // A saved version is served to anyone who can open the estimate: it never carries costs.
    const snapshot = full(e.id, NOBODY);
    db.run("INSERT INTO document_versions (id, document_id, revision, number, snapshot_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING", [
      `${e.id}:${e.revision}`, e.id, e.revision, e.number, JSON.stringify(snapshot), user.id, now(),
    ]);
    const revision = e.revision + 1;
    const base = e.revision > 0 ? e.number.replace(/-\d+$/, "") : e.number;
    db.run(
      `UPDATE documents SET revision = ?, number = ?, status = 'draft', approved_at = NULL, approved_via = NULL, approved_by_name = NULL,
         approval_note = NULL, approval_recorded_by = NULL, for_job_id = COALESCE(?, for_job_id), updated_at = ? WHERE id = ?`,
      [revision, `${base}-${revision}`, forJob?.id ?? null, now(), e.id],
    );
    // What the client declined stays on the version they declined it in, not on the next one.
    writeLines(e.id, currentLines(e.id).filter((l) => !l.declined), user.id);
  }

  /**
   * The approved estimate back on its job card: lines it has update theirs (quantity, price, discount, details);
   * declined ones come off the job card; new ones are added; job card lines it doesn't have stay as they are.
   */
  function writeBack(e: DocRow, userId: string) {
    const job = estimateJob(e);
    if (!job || !linesEditable(job)) return;
    const est = currentLines(e.id);
    const queue = new Map<string, number[]>();
    est.forEach((l, i) => queue.set(lineKey(l), [...(queue.get(lineKey(l)) ?? []), i]));
    const used = new Set<number>();
    const out: LineWrite[] = [];
    for (const j of currentLines(job.id)) {
      const i = queue.get(lineKey(j))?.shift();
      if (i === undefined) { out.push(j); continue; }
      used.add(i);
      const a = est[i]!;
      if (a.declined) continue;
      out.push({ ...j, qty: a.qty, unitPriceFils: a.unitPriceFils, discountPct: a.discountPct, details: a.details, unit: a.unit });
    }
    est.forEach((a, i) => { if (!used.has(i) && !a.declined) out.push({ ...a, declined: false, poLineId: null, unitIds: [] }); });
    // The client's yes is a fact: it never fails for stock (the shelf may go below zero, as sync allows).
    writeLines(job.id, out, userId, { block: false });
  }

  /** Records an estimate's approval (how, who, when, who recorded it) and writes it back to its job card. */
  function recordApproval(e: DocRow, a: { via: string; byName: string | null; at: string; note: string | null; recordedBy?: string | null }, user: { id: string }) {
    db.run(
      `UPDATE documents SET status = 'approved', approved_at = ?, approved_via = ?, approved_by_name = ?, approval_note = ?, approval_recorded_by = ?,
         updated_at = ? WHERE id = ?`,
      [a.at, a.via, a.byName, a.note, a.recordedBy === undefined ? user.id : a.recordedBy, now(), e.id],
    );
    // Its job card is approved too (from Open), so its parts now leave the shelf; a cancelled one stays as it is.
    const job = estimateJob(e);
    if (job && job.status === "open" && !job.cancelled_at) db.run("UPDATE documents SET status = 'approved', updated_at = ? WHERE id = ?", [now(), job.id]);
    writeBack(getDoc(e.id)!, user.id);
  }

  /** "Create estimate" on a job card: made with its lines; once there, its new lines join it (re-estimated if approved). */
  app.post<{ Params: { id: string } }>("/api/documents/:id/estimate", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("jobcard", "edit"));
    const check = () => {
      const job = getDoc(req.params.id);
      if (!job) throw notFound("Document not found");
      if (job.type !== "jobcard") throw badRequest("Estimates are made from a job card");
      refuseCancelled(job);
      if (job.status === "converted") throw conflict(`${job.number} has been invoiced`);
      refuseArchived(db, job.customer_id, job.vehicle_id);
      return job;
    };
    const first = check();
    const reserved = jobEstimate(first) ? null : await reserveNumber(numbers, "estimate");
    const id = db.tx(() => {
      const job = check();
      const e = jobEstimate(job);
      if (!e) {
        const estId = insertDoc(user, {
          type: "estimate", customerId: job.customer_id, vehicleId: job.vehicle_id, odometer: job.odometer, notes: job.notes, sourceId: null,
          pricesIncludeVat: !!job.prices_include_vat,
        }, currentLines(job.id).map(asEstimateLine), reserved);
        db.run("UPDATE documents SET for_job_id = ? WHERE id = ?", [job.id, estId]);
        return estId;
      }
      if (!linesEditable(e)) revise(e, user, job);
      bringJobLines(getDoc(e.id)!, job, user.id);
      return e.id;
    });
    return { document: full(id, user) };
  });

  /** "Re-estimate" on an estimate that was sent, approved or converted: the next version (EST-00012-1). */
  app.post<{ Params: { id: string } }>("/api/documents/:id/revise", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("estimate", "edit"));
    db.tx(() => {
      const e = getDoc(req.params.id);
      if (!e) throw notFound("Document not found");
      if (e.type !== "estimate") throw badRequest("Only estimates are re-estimated");
      refuseCancelled(e);
      if (e.status === "draft") throw conflict(`${e.number} is a draft: change it as it is`);
      const job = estimateJob(e);
      if (job && job.status === "converted") throw conflict(`${job.number} has been invoiced`);
      revise(e, user, job);
    });
    return { document: full(req.params.id, user) };
  });

  /** An earlier version of an estimate, as it was (to view or print). */
  app.get<{ Params: { id: string; revision: string } }>("/api/documents/:id/versions/:revision", async (req) => {
    // Only estimates keep versions.
    requireAction(sessionUser(db, req), docAction("estimate", "view"));
    const v = db.get<{ snapshot_json: string }>("SELECT snapshot_json FROM document_versions WHERE document_id = ? AND revision = ?", [req.params.id, Number(req.params.revision)]);
    if (!v) throw notFound("No such version");
    return { document: JSON.parse(v.snapshot_json) };
  });

  // ---- The client's signing link: the client approves an estimate on a page of its own (served by the cloud) ----

  interface LinkRow {
    id: string; document_id: string; revision: number; token_hash: string; expires_at: string; created_by: string | null; created_at: string;
    voided_at: string | null; signed_at: string | null; signed_name: string | null; signature_png: string | null;
  }
  const LINK_DAYS = 14;
  const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
  const latestLink = (docId: string) =>
    db.get<LinkRow>("SELECT * FROM estimate_links WHERE document_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", [docId]) ?? null;

  /** Where a link stands: open to sign, signed, or why it no longer works. */
  function linkState(l: LinkRow, e: DocRow | undefined): "open" | "signed" | "voided" | "expired" | "changed" {
    if (l.signed_at) return "signed";
    if (l.voided_at) return "voided";
    if (!e || e.revision !== l.revision || !["draft", "sent"].includes(e.status)) return "changed";
    if (Date.parse(l.expires_at) <= auth.clock()) return "expired";
    // A newer link replaced it.
    if (latestLink(e.id)?.id !== l.id) return "voided";
    return "open";
  }

  /** The estimate's latest link, as the garage's screens see it (never the token: only its hash is kept). */
  function signingLinkOf(d: DocRow) {
    if (d.type !== "estimate") return {};
    const l = latestLink(d.id);
    if (!l) return { signingLink: null };
    const by = l.created_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [l.created_by])?.name ?? null : null;
    return { signingLink: { createdAt: l.created_at, createdBy: by, expiresAt: l.expires_at, state: linkState(l, d), signedAt: l.signed_at, signedName: l.signed_name } };
  }

  /** The signature an estimate was approved with online (for the screen and the printout). */
  const signatureOf = (d: DocRow) =>
    d.approved_via === "link"
      ? db.get<{ signature_png: string | null }>("SELECT signature_png FROM estimate_links WHERE document_id = ? AND signed_at IS NOT NULL ORDER BY signed_at DESC LIMIT 1", [d.id])?.signature_png ?? null
      : null;

  /** "Signing link": a new link for a draft or sent estimate (any earlier one stops working). The token is shown once. */
  app.post<{ Params: { id: string } }>("/api/documents/:id/signing-link", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("estimate", "edit"));
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(auth.clock() + LINK_DAYS * 86_400_000).toISOString();
    db.tx(() => {
      const e = getDoc(req.params.id);
      if (!e) throw notFound("Document not found");
      if (e.type !== "estimate") throw badRequest("Only estimates are signed online");
      refuseCancelled(e);
      if (!["draft", "sent"].includes(e.status)) throw conflict(`${e.number} is ${e.status === "approved" ? "already approved" : "converted"}`);
      if (!db.get("SELECT 1 FROM document_lines WHERE document_id = ?", [e.id])) throw badRequest("Add the work to the estimate first");
      const t = now();
      db.run("UPDATE estimate_links SET voided_at = ? WHERE document_id = ? AND voided_at IS NULL AND signed_at IS NULL", [t, e.id]);
      db.run(
        "INSERT INTO estimate_links (id, document_id, revision, token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [newId(), e.id, e.revision, hashToken(token), expiresAt, user.id, t],
      );
      // Sent to the client now.
      if (e.status === "draft") db.run("UPDATE documents SET status = 'sent', updated_at = ? WHERE id = ?", [t, e.id]);
      audit(db, { action: "estimate.link", entity: "document", entityId: e.id, after: { document: e.number }, userId: user.id });
    });
    return { token, expiresAt, document: full(req.params.id, user) };
  });

  /** "Void link": the estimate's link stops working. */
  app.post<{ Params: { id: string } }>("/api/documents/:id/signing-link/void", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("estimate", "edit"));
    const e = getDoc(req.params.id);
    if (e) refuseCancelled(e);
    db.run("UPDATE estimate_links SET voided_at = ? WHERE document_id = ? AND voided_at IS NULL AND signed_at IS NULL", [now(), req.params.id]);
    return { document: full(req.params.id, user) };
  });

  /** What the client's page shows: the printed estimate's content (no costs), or only why the link doesn't work. */
  function signView(l: LinkRow) {
    const e = getDoc(l.document_id);
    const state = linkState(l, e);
    const g = garage(db);
    const garageInfo = g ? { name: g.name, phone: g.phone, email: g.email, address: garageOut(db, g).address } : null;
    if (!e || (state !== "open" && state !== "signed")) return { state, garage: garageInfo };
    // A signed link shows the version that was signed (its lines, with what was declined), even after a later change.
    const shown = state === "signed" && e.revision !== l.revision
      ? JSON.parse(db.get<{ snapshot_json: string }>("SELECT snapshot_json FROM document_versions WHERE document_id = ? AND revision = ?", [e.id, l.revision])?.snapshot_json ?? "null")
      : null;
    const d = shown ?? full(e.id, NOBODY);
    return {
      state, garage: garageInfo,
      signed: state === "signed" ? { name: l.signed_name, at: l.signed_at } : null,
      estimate: {
        number: d.number, date: d.createdAt, customerName: d.customer?.name ?? null, notes: d.notes, pricesIncludeVat: d.pricesIncludeVat,
        vehicle: d.vehicle ? { plate: d.vehicle.plate, make: d.vehicle.make, model: d.vehicle.model, year: d.vehicle.year } : null,
        lines: (d.lines as { kind: string; description: string; details: string | null; qty: number; unit: string | null; unitPriceFils: number; discountPct: number; grossFils: number; declined: boolean; suppliedBy: string; condition: string }[]).map((x) => ({
          kind: x.kind, description: x.description, details: x.details, qty: x.qty, unit: x.unit, unitPriceFils: x.unitPriceFils, discountPct: x.discountPct,
          grossFils: x.grossFils, declined: x.declined, used: x.condition === "used", suppliedByFleetFix: x.suppliedBy === "fleetfix",
        })),
        totals: d.totals,
      },
    };
  }

  const linkByToken = (token: string) =>
    /^[A-Za-z0-9_-]{20,100}$/.test(token) ? db.get<LinkRow>("SELECT * FROM estimate_links WHERE token_hash = ?", [hashToken(token)]) : undefined;

  /** A link to an estimate the garage cancelled no longer works. */
  const refuseCancelledLink = (l: LinkRow) => {
    if (getDoc(l.document_id)?.cancelled_at) throw new HttpError(410, "This estimate was cancelled", "cancelled");
  };

  /** The client's page (no sign-in: the token is the key). */
  app.get<{ Params: { token: string } }>("/api/public/sign/:token", async (req) => {
    const l = linkByToken(req.params.token);
    if (!l) throw notFound("This link isn't valid. Ask the garage for a new one.");
    refuseCancelledLink(l);
    return signView(l);
  });

  /** The client approves: their name, signature and the lines they left unticked. Recorded as "Signed online". */
  app.post<{ Params: { token: string } }>("/api/public/sign/:token", async (req) => {
    const input = estimateSignSchema.parse(req.body);
    const result = db.tx(() => {
      const l = linkByToken(req.params.token);
      if (!l) throw notFound("This link isn't valid. Ask the garage for a new one.");
      refuseCancelledLink(l);
      const e = getDoc(l.document_id)!;
      const state = linkState(l, e);
      if (state === "signed") throw conflict("This estimate is already approved. Thank you.");
      if (state === "expired") throw conflict("This link has expired. Ask the garage for a new one.");
      if (state !== "open") throw conflict("This estimate has changed. Ask the garage for a new link.");
      const lines = currentLines(e.id);
      const declined = new Set(input.declined);
      if (input.declined.some((p) => p >= lines.length)) throw badRequest("That line isn't on the estimate");
      if (declined.size >= lines.length) throw badRequest("Tick the work you approve");
      // The approval acts as whoever sent the link (the job card's lines and stock follow, as with Record approval).
      const sender = (l.created_by && db.get<{ id: string }>("SELECT id FROM users WHERE id = ?", [l.created_by]))
        || db.get<{ id: string }>("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1")!;
      writeLines(e.id, lines.map((x, i) => ({ ...x, declined: declined.has(i) })), sender.id);
      const t = now();
      recordApproval(getDoc(e.id)!, { via: "link", byName: input.name, at: t, note: null, recordedBy: null }, sender);
      db.run("UPDATE estimate_links SET signed_at = ?, signed_name = ?, signature_png = ?, signed_ip = ?, signed_agent = ? WHERE id = ?", [
        t, input.name, input.signature, req.ip ?? null, String(req.headers["user-agent"] ?? "").slice(0, 300) || null, l.id,
      ]);
      audit(db, { action: "estimate.signed", entity: "document", entityId: e.id, after: { document: e.number, name: input.name }, userId: null });
      return db.get<LinkRow>("SELECT * FROM estimate_links WHERE id = ?", [l.id])!;
    });
    return signView(result);
  });

  /**
   * A job card with no estimate (a walk-in who agreed at the counter), or one converted from an estimate that wasn't
   * approved: its approval recorded on it, and it becomes Approved, so its parts leave the shelf. One with an estimate
   * still open is approved through the estimate.
   */
  function approveJob(job: DocRow, a: { via: string; byName: string; at: string; note: string | null }, user: { id: string }) {
    // Its estimate takes the approval, unless it was converted before it was approved (the old way): then here.
    const e = jobEstimate(job);
    if (e && e.status !== "converted") throw conflict(`Record the approval on ${e.number}`);
    if (job.status !== "open") throw conflict(`${job.number} is already approved`);
    db.run(
      `UPDATE documents SET status = 'approved', approved_at = ?, approved_via = ?, approved_by_name = ?, approval_note = ?, approval_recorded_by = ?,
         updated_at = ? WHERE id = ?`,
      [a.at, a.via, a.byName, a.note, user.id, now(), job.id],
    );
    reconcileDocumentStock(db, job.id, user.id, { block: false });
  }

  /** A job card's steps: Approved → In progress → QC → Completed (QC failed goes back; Completed can be reopened). */
  const STEP_MOVES: Record<JobStep, { from: string; to: string; label: string }> = {
    start: { from: "approved", to: "in_progress", label: "Work started" },
    ready_for_qc: { from: "in_progress", to: "qc", label: "Ready for QC" },
    qc_passed: { from: "qc", to: "completed", label: "QC passed" },
    qc_failed: { from: "qc", to: "in_progress", label: "QC failed" },
    reopen: { from: "completed", to: "in_progress", label: "Reopened" },
  };

  app.post<{ Params: { id: string } }>("/api/documents/:id/step", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("jobcard", "edit"));
    const { step, note } = jobStepSchema.parse(req.body);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      if (d.type !== "jobcard") throw badRequest("Only job cards have steps");
      refuseCancelled(d);
      if (d.status === "converted") throw conflict(`${d.number} has been invoiced`);
      const move = STEP_MOVES[step];
      if (d.status === "open") throw conflict(`${d.number} isn't approved yet`);
      if (d.status !== move.from) throw conflict(`${d.number} is ${d.status === "in_progress" ? "in progress" : d.status === "qc" ? "waiting for QC" : d.status}`);
      if (step === "qc_failed" && !note) throw badRequest("Say what needs fixing");
      const t = now();
      if (step === "qc_passed" || step === "qc_failed") {
        db.run("UPDATE documents SET status = ?, qc_result = ?, qc_by = ?, qc_at = ?, qc_note = ?, updated_at = ? WHERE id = ?", [
          move.to, step === "qc_passed" ? "passed" : "failed", user.id, t, note, t, d.id,
        ]);
      } else if (step === "reopen") {
        db.run("UPDATE documents SET status = ?, qc_result = NULL, qc_by = NULL, qc_at = NULL, qc_note = NULL, updated_at = ? WHERE id = ?", [move.to, t, d.id]);
      } else {
        db.run("UPDATE documents SET status = ?, updated_at = ? WHERE id = ?", [move.to, t, d.id]);
      }
      audit(db, { action: `job.${step}`, entity: "document", entityId: d.id, after: { document: d.number, step: move.label, note }, userId: user.id });
    });
    return { document: full(req.params.id, user) };
  });

  /** "Record approval": the client approved the estimate — how, who, when — and which lines they declined. */
  app.post<{ Params: { id: string } }>("/api/documents/:id/approve", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("estimate", "edit"));
    const input = estimateApprovalSchema.parse(req.body);
    const at = input.at ?? now();
    if (Date.parse(at) > Date.now() + 120_000) throw badRequest("The approval can't be later than now");
    const jobId = db.tx(() => {
      const e = getDoc(req.params.id);
      if (!e) throw notFound("Document not found");
      refuseCancelled(e);
      if (e.type === "jobcard") {
        approveJob(e, { via: input.via, byName: input.byName, at, note: input.note }, user);
        return e.id;
      }
      if (e.type !== "estimate") throw badRequest("Only estimates and job cards are approved");
      if (e.status === "approved") throw conflict(`${e.number} is already approved`);
      if (e.status === "converted") throw conflict(`${e.number} has been converted`);
      const declined = new Set(input.declined);
      const lines = currentLines(e.id);
      if (input.declined.some((p) => p >= lines.length)) throw badRequest("That line isn't on the estimate");
      writeLines(e.id, lines.map((l, i) => ({ ...l, declined: declined.has(i) })), user.id);
      recordApproval(getDoc(e.id)!, { via: input.via, byName: input.byName, at, note: input.note }, user);
      return estimateJob(getDoc(e.id)!)?.id ?? null;
    });
    const warning = jobId ? belowZero(jobId) : null;
    return { document: full(req.params.id, user), ...(warning ? { warning } : {}) };
  });

  /** After an approval took a job card's parts: the shelf counts it left below zero (the approval never fails for stock). */
  function belowZero(jobId: string): string | null {
    const low = db.all<{ part_no: string; on_hand: number; unit: string }>(
      `SELECT DISTINCT p.part_no, p.on_hand, p.unit FROM stock_movements m JOIN parts p ON p.id = m.part_id
       WHERE m.document_id = ? AND p.stocked = 1 AND p.on_hand < 0 ORDER BY p.part_no`, [jobId],
    );
    return low.length ? `Not enough on the shelf: ${low.map((p) => `${p.part_no} is at ${p.on_hand} ${p.unit}`).join(", ")}. Order more.` : null;
  }

  app.post<{ Params: { id: string } }>("/api/documents/:id/convert", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const before = getDoc(req.params.id);
    const convertsTo = before && CONVERTS_TO[before.type as DocType];
    // Converting makes the next document: an estimate into a job card needs Job cards Edit, a job card into an invoice
    // Invoices Edit (and seeing the job card it comes from). A cancelled one is refused before a number is taken.
    if (before) {
      requireAction(user, docAction(before.type as DocType, "view"));
      requireAction(user, docAction(convertsTo || (before.type as DocType), "edit"));
      refuseCancelled(before);
    }
    // A job card from an approved estimate starts Approved and takes its stock; from one not approved, Open (none).
    if (before && convertsTo === "jobcard" && before.status === "approved" && blockStock()) {
      const lines = db.all<{ kind: string; part_id: string | null; qty: number; supplied_by: string }>(
        "SELECT kind, part_id, qty, supplied_by FROM document_lines WHERE document_id = ?", [before.id],
      ).map((l) => ({ kind: l.kind, partId: l.part_id, qty: l.qty, suppliedBy: l.supplied_by }));
      checkStockAvailable(db, lines, [before.id]);
    }
    // An estimate becoming a job card is where most jobs start: the credit limit applies here too, before a number.
    const { approval } = z.object({ approval: approvalSchema.optional() }).parse(req.body ?? {});
    if (before) refuseArchived(db, before.customer_id, before.vehicle_id);
    const limit = before && convertsTo === "jobcard" ? checkCreditLimit(user, before.customer_id, before.gross_fils, approval) : {};
    const reserved = convertsTo ? await reserveNumber(numbers, convertsTo) : null;
    const id = db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      refuseCancelled(d);
      const target = CONVERTS_TO[d.type];
      if (!target) throw badRequest("Invoices can't be converted");
      refuseArchived(db, d.customer_id, d.vehicle_id);
      // Made into something already (one that was cancelled doesn't count: the job card is invoiced again).
      if (d.status === "converted" || db.get("SELECT 1 FROM documents WHERE source_id = ? AND cancelled_at IS NULL", [d.id])) {
        throw conflict(`${d.number} has already been converted`);
      }
      if (d.for_job_id) throw conflict(`${d.number} is for ${getDoc(d.for_job_id)?.number ?? "a job card"}`);
      // What the client declined isn't work to do.
      const lines = db.all<LineRow>("SELECT * FROM document_lines WHERE document_id = ? AND declined = 0 ORDER BY position", [d.id]).map((l) => ({
        kind: l.kind as LineInput["kind"], description: l.description, qty: l.qty, unitPriceFils: l.unit_price_fils, discountPct: l.discount_pct,
        partId: l.part_id, suppliedBy: l.supplied_by as LineInput["suppliedBy"], poLineId: l.po_line_id, unitIds: unitIdsOf(l), kitJson: l.kit_json ?? null,
        details: l.details ?? null, unit: l.unit ?? null, condition: l.condition,
      }));
      const newDocId = insertDoc(user, {
        type: target, customerId: d.customer_id, vehicleId: d.vehicle_id, odometer: d.odometer, notes: d.notes, sourceId: d.id, pricesIncludeVat: !!d.prices_include_vat,
        ...(target === "jobcard" && d.status === "approved" ? { status: "approved" } : {}),
      }, lines, target === convertsTo ? reserved : null);
      // The overall discount goes with the work, with its confirmation.
      if (d.discount_kind) {
        db.run(
          `UPDATE documents SET discount_kind = ?, discount_value = ?, discount_confirmed_by = ?, discount_confirmed_at = ?, discount_remark = ?,
             discount_confirmed_pct = ? WHERE id = ?`,
          [d.discount_kind, d.discount_value, d.discount_confirmed_by, d.discount_confirmed_at, d.discount_remark, d.discount_confirmed_pct, newDocId],
        );
        if (!d.promo_code) writeLines(newDocId, lines, user.id);
      }
      // The promo code goes with the work (it's checked again when the invoice is issued).
      if (d.promo_code) {
        db.run("UPDATE documents SET promo_code = ?, promo_kind = ?, promo_value = ?, promo_applies = ? WHERE id = ?", [d.promo_code, d.promo_kind, d.promo_value, d.promo_applies, newDocId]);
        writeLines(newDocId, lines, user.id);
      }
      db.run("UPDATE documents SET status = 'converted', updated_at = ? WHERE id = ?", [now(), d.id]);
      if (limit.approvedBy) {
        audit(db, { action: "credit.override", entity: "document", entityId: newDocId, after: { document: getDoc(newDocId)?.number ?? null, approvedBy: limit.approvedBy }, userId: user.id });
      }
      return newDocId;
    });
    return { document: full(id, user), ...(limit.warning ? { warning: limit.warning } : {}) };
  });

  type IssueInput = z.infer<typeof issueSchema>;

  /**
   * Issuing a corrected draft that holds more money than it charges: what happens to the rest. Refunded (needs
   * payments.record; a walk-in customer gets all of it back, dated from the invoice's day to today, not in a locked
   * period), or kept as credit (not for a walk-in). Returns the refund to record, or null (nothing left over, or kept
   * as credit). Throws when the choice is missing or wrong, so it runs before a receipt number is reserved.
   */
  function heldDifference(d: DocRow, input: IssueInput, user: SessionUser): { refund: z.infer<typeof refundSchema>; oldNumber: string } | null {
    if (d.type !== "invoice" || d.status !== "draft" || !d.reissue_of || d.held_fils <= d.gross_fils) return null;
    const left = d.held_fils - d.gross_fils;
    const oldNumber = getDoc(d.reissue_of)?.number ?? "the cancelled invoice";
    if (!input.difference) throw badRequest(`${formatAED(left)} is left over from ${oldNumber}: refund it or keep it as credit`);
    const walkIn = !!db.get<{ w: number }>("SELECT walk_in AS w FROM customers WHERE id = ?", [d.customer_id])?.w;
    if (input.difference === "credit") {
      if (walkIn) throw badRequest(`A walk-in customer can't be left with credit: refund the ${formatAED(left)}`);
      return null;
    }
    requireAction(user, "payments.record");
    const refund = input.refund;
    if (!refund) throw badRequest("Enter the refund amount, method and date");
    if (refund.amountFils > left) throw badRequest(`You can refund up to ${formatAED(left)}`);
    if (walkIn && refund.amountFils < left) throw badRequest(`A walk-in customer can't be left with credit: refund all ${formatAED(left)}`);
    const day = input.date ?? d.doc_date ?? dubaiDate(now());
    if (refund.date > dubaiDate(now())) throw badRequest("The payment date can't be in the future");
    if (refund.date < day) throw badRequest(`A refund can't be dated before its invoice (${formatDay(day)})`);
    checkNotLocked(db, refund.date);
    return { refund, oldNumber };
  }

  app.post<{ Params: { id: string } }>("/api/documents/:id/issue", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "invoices.issue");
    const input = issueSchema.parse(req.body ?? {});
    // A corrected draft's leftover money refunded at issue: checked, with the invoice's own cheap refusals (nothing to
    // charge, its date, the shelf), and only then its receipt number reserved.
    const before = getDoc(req.params.id);
    const refundAsked = !!before && !!heldDifference(before, input, user);
    if (before && refundAsked) {
      if (before.gross_fils <= 0) throw badRequest("Add at least one charged line before issuing");
      checkInvoiceDay(input.date ?? before.doc_date ?? dubaiDate(now()));
      if (blockStock()) checkStockDifference(db, before.id);
    }
    const refundReserved = refundAsked ? await reserveNumber(numbers, "receipt") : null;
    const result = db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      if (d.type !== "invoice") throw badRequest("Only invoices are issued");
      refuseCancelled(d);
      if (d.status !== "draft") throw conflict(`${d.number} is already issued`);
      if (d.gross_fils <= 0 && d.promo_code && d.promo_discount_fils > 0) {
        throw badRequest(`Promo ${d.promo_code} takes the whole bill to AED 0.00, and an invoice needs something to charge. Remove the promo, or add a charged line.`);
      }
      if (d.gross_fils <= 0) throw badRequest("Add at least one charged line before issuing");
      if (discountInfo(d)?.needsConfirmation) throw conflict("The discount is above the limit: confirm it with a remark first");
      const c = creditCustomer(d.customer_id)!;
      const lpo = input.lpoNumber ?? d.lpo_number;
      if (c.lpo_required && !lpo) throw badRequest("This customer needs an LPO number on the invoice");
      // A promo code is checked again now: it may have expired or been used up since it was applied.
      if (d.promo_code) {
        const code = findCode(db, d.promo_code);
        // The same base as when it was applied: the matching lines before the promo, before VAT.
        const base = code ? promoShares(currentLines(d.id), { kind: code.kind, value: code.value, appliesTo: code.applies_to }, !!d.prices_include_vat).baseNetFils : 0;
        const problem = code ? codeProblem(db, code, d, base) : "No such code any more";
        if (problem) {
          if (!input.promoOverride || !can(user, "credit.override")) throw conflict(`Promo ${d.promo_code}: ${problem}`);
          db.run("UPDATE documents SET promo_override_by = ? WHERE id = ?", [user.id, d.id]);
          audit(db, { action: "promo.override", entity: "document", entityId: d.id, after: { document: d.number, code: d.promo_code, problem }, userId: user.id });
        }
      }
      // The invoice's date: as given, else the one chosen on the draft, else today.
      const t = now();
      const day = input.date ?? d.doc_date ?? dubaiDate(t);
      checkInvoiceDay(day);
      // A corrected draft made out to another customer: the money held for it moves to them at issue (as much of it as
      // the old customer still has), so it pays their invoice and doesn't count against their credit limit.
      const old = d.type === "invoice" && d.reissue_of && d.held_fils > 0 ? getDoc(d.reissue_of) : undefined;
      const moveFrom = old && old.customer_id !== d.customer_id ? old.customer_id : null;
      const moving = moveFrom
        ? Math.min(d.held_fils, availableOf(customerBalance(db, moveFrom).creditFils, heldCreditFils(db, moveFrom) - d.held_fils)) : 0;
      const customerName = (id: string) => db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [id])!.name;
      // Moving a customer's money to someone else is for Accounts and Admin (the Move credit right), or their approval on the spot.
      const moveApprovedBy = moveFrom && moving > 0 && !can(user, "credit.move")
        ? approvalBy(input.approval, (u) => can(u, "credit.move"), () => new HttpError(403,
          `Moving ${formatAED(moving)} of credit from ${customerName(moveFrom)} to ${customerName(d.customer_id)} needs someone allowed to move credit`,
          "credit_move_approval"), (n) => `${n} isn't allowed to move credit`)
        : undefined;
      const limit = checkCreditLimit(user, d.customer_id, d.gross_fils - moving, input.approval);
      const difference = heldDifference(d, input, user);
      // The draft changed since the checks above (now a refund is due, and no number was asked for it): issue it again.
      if (difference && !refundAsked) throw conflict(`${d.number} was changed: try issuing it again`);
      // The tyres and batteries named may have been fitted elsewhere since the draft was saved.
      checkLineUnits(db, chainOf(db, d.id), currentLines(d.id));
      // A corrected draft moves only the difference from the invoice it corrects (its chain counts what that one took).
      reconcileDocumentStock(db, d.id, user.id, { block: blockStock() });
      const issuedAt = timeForDay(day, t);
      const due = dueDate(issuedAt, c.terms_days ?? getSettings(db).credit.defaultTermsDays, !!c.credit_allowed);
      db.run("UPDATE documents SET status = 'issued', issued_at = ?, doc_date = ?, due_date = ?, lpo_number = ?, updated_at = ? WHERE id = ?", [issuedAt, day, due, lpo, t, d.id]);
      let moved: string | null = null;
      if (moveFrom) {
        if (moving > 0) transferCredit(db, moveFrom, d.customer_id, moving, d.id, user.id, moveApprovedBy);
        // Only what moved is held for it now (the new customer's own credit isn't used without asking).
        if (moving < d.held_fils) db.run("UPDATE documents SET held_fils = ? WHERE id = ?", [moving, d.id]);
        if (moving > 0) moved = `${formatAED(moving)} of credit moved from ${customerName(moveFrom)} to ${customerName(d.customer_id)}`;
      }
      // The money held for a corrected invoice goes against it; what's left over is refunded or stays as credit.
      settleHeldCredit(db, d.id, user);
      let refundId: string | null = null;
      if (difference) {
        refundId = recordReceipt(db, numbers, {
          customerId: d.customer_id, amountFils: -difference.refund.amountFils, method: difference.refund.method, reference: null,
          receivedAt: timeForDay(difference.refund.date, now()), reason: `Difference on re-issue of ${difference.oldNumber}`, documentId: d.id,
        }, user, refundReserved);
      }
      if (limit.approvedBy) {
        audit(db, { action: "credit.override", entity: "document", entityId: d.id, after: { document: d.number, approvedBy: limit.approvedBy }, userId: user.id });
      }
      if (day !== dubaiDate(t)) audit(db, { action: "document.dated", entity: "document", entityId: d.id, after: { document: d.number, date: day }, userId: user.id });
      const order = outOfOrder(d, day);
      return { ...limit, refundId, warning: [moved, limit.warning, order].filter(Boolean).join(" ") || undefined };
    });
    return { document: full(req.params.id, user), ...(result.warning ? { warning: result.warning } : {}), ...(result.refundId ? { refundId: result.refundId } : {}) };
  });

  type SourceLine = {
    id: string; position: number; kind: string; description: string; qty: number; unit_price_fils: number; discount_pct: number; part_id: string | null; supplied_by: string;
    part_stocked: number | null; net_fils: number; vat_fils: number; promo_fils: number; unit_ids_json?: string; kit_json?: string | null; part_is_kit?: number | null;
    details: string | null; unit: string | null; condition: LineCondition;
  };

  /**
   * The lines a credit note would take: chosen invoice lines and quantities (or everything still uncredited), each
   * no more than what's left after earlier credit notes. Throws a plain 400 otherwise.
   */
  function creditLeft(inv: DocRow): { line: SourceLine; qty: number; unitIds: string[] }[] {
    const lines = db.all<SourceLine>(
      "SELECT dl.*, p.stocked AS part_stocked, p.is_kit AS part_is_kit FROM document_lines dl LEFT JOIN parts p ON p.id = dl.part_id WHERE dl.document_id = ? ORDER BY dl.position",
      [inv.id],
    );
    const left = (l: SourceLine) => {
      const credited = db.get<{ q: number }>(
        `SELECT COALESCE(SUM(cl.qty), 0) AS q FROM document_lines cl JOIN documents c ON c.id = cl.document_id
         WHERE cl.source_line_id = ? AND c.type = 'credit_note' AND c.status = 'issued'`,
        [l.id],
      )!.q;
      return Math.round((l.qty - credited) * 1000) / 1000;
    };
    return lines.map((line) => ({ line, qty: left(line), unitIds: [] as string[] })).filter((x) => x.qty > 0);
  }

  function creditLines(inv: DocRow, chosen: { lineId: string; qty: number; unitIds?: string[] }[] | undefined): { line: SourceLine; qty: number; unitIds: string[] }[] {
    const open = creditLeft(inv);
    if (!chosen) {
      if (!open.length) throw badRequest(`Everything on ${inv.number} has already been credited`);
      return open;
    }
    const lines = db.all<SourceLine>(
      "SELECT dl.*, p.stocked AS part_stocked, p.is_kit AS part_is_kit FROM document_lines dl LEFT JOIN parts p ON p.id = dl.part_id WHERE dl.document_id = ? ORDER BY dl.position",
      [inv.id],
    );
    const left = (l: SourceLine) => open.find((o) => o.line.id === l.id)?.qty ?? 0;
    return chosen.map((c) => {
      const line = lines.find((l) => l.id === c.lineId);
      if (!line) throw badRequest("That line isn't on the invoice");
      const remaining = left(line);
      if (c.qty > remaining) throw badRequest(`Only ${remaining} left to credit on line ${line.position + 1}`);
      return { line, qty: c.qty, unitIds: c.unitIds ?? [] };
    });
  }

  type CreditNoteInput = z.infer<typeof creditNoteSchema>;

  /** Parts left on the car must be lines of the invoice. */
  function checkNoReturn(inv: DocRow, input: CreditNoteInput): void {
    const onInvoice = new Set(db.all<{ id: string }>("SELECT id FROM document_lines WHERE document_id = ?", [inv.id]).map((r) => r.id));
    for (const lineId of input.noReturnLineIds) if (!onInvoice.has(lineId)) throw badRequest(`That line isn't on ${inv.number}`);
  }

  /**
   * Issues a credit note against an issued invoice (call inside db.tx, with the number reserved before it): its lines,
   * the stocked parts back on the shelf, the invoice's money recomputed and any overpayment released. Returns its id.
   * Used by the credit-note route and by cancelling an issued invoice.
   */
  function issueCreditNote(inv: DocRow, input: CreditNoteInput, user: SessionUser, reserved: Reserved | null): string {
    const lines = creditLines(inv, input.lines);
    checkNoReturn(inv, input);
    const noReturn = new Set(input.noReturnLineIds);
    const { series, seq, number } = nextNumber("credit_note", reserved);
    const cnId = newId();
    const t = now();
    const day = input.date ?? dubaiDate(t);
    db.run(
      `INSERT INTO documents (id, type, series, seq, number, status, customer_id, vehicle_id, odometer, source_id, issued_at, prices_include_vat, reason,
         created_by, created_at, updated_at, doc_date)
       VALUES (?, 'credit_note', ?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cnId, series, seq, number, inv.customer_id, inv.vehicle_id, inv.odometer, inv.id, timeForDay(day, t), inv.prices_include_vat, input.reason, user.id, t, t, day],
    );
    const rate = vatRate();
    let net = 0, vat = 0, gross = 0;
    lines.forEach(({ line, qty, unitIds }, i) => {
      // A line with a promo share credits its own (discounted) amounts in proportion, never the list price; the
      // credit that takes the line's last quantity takes exactly what's left of it (no fil over or short).
      const before = db.get<{ q: number; n: number; v: number }>(
        `SELECT COALESCE(SUM(cl.qty), 0) AS q, COALESCE(SUM(cl.net_fils), 0) AS n, COALESCE(SUM(cl.vat_fils), 0) AS v FROM document_lines cl
         JOIN documents c ON c.id = cl.document_id WHERE cl.source_line_id = ? AND c.type = 'credit_note' AND c.status = 'issued'`, [line.id],
      )!;
      const lastOfLine = Math.round((before.q + qty) * 1000) >= Math.round(line.qty * 1000);
      const share = (v: number, done: number) => (lastOfLine ? v - done : Math.round((v * qty) / line.qty));
      const pn = share(line.net_fils, before.n);
      const pv = share(line.vat_fils, before.v);
      const tt = line.promo_fils > 0
        ? { netFils: pn, vatFils: pv, grossFils: pn + pv }
        : lineTotals({ qty, unitPriceFils: line.unit_price_fils, discountPct: line.discount_pct }, rate, !!inv.prices_include_vat);
      net += tt.netFils; vat += tt.vatFils; gross += tt.grossFils;
      // Tyres and batteries coming back: the ones named (or the line's last ones) go back on the shelf.
      // Recorded even when returnToStock is false: the credit note says what was left on the car.
      const stays = noReturn.has(line.id);
      const kit = line.kind === "part" && line.part_id && line.supplied_by === "garage" && !line.part_stocked && (line.kit_json || line.part_is_kit) ? kitPartsOf(db, line.part_id, line.kit_json) : [];
      const back = input.returnToStock && !stays && line.kind === "part" && line.part_id && line.part_stocked && line.supplied_by === "garage"
        ? returnUnits(db, inv.id, unitIdsOf(line), qty, unitIds, line.description) : [];
      if (unitIds.length && !back.length) throw badRequest("Only parts going back on the shelf take units");
      db.run(
        `INSERT INTO document_lines (id, document_id, position, kind, description, qty, unit_price_fils, discount_pct, net_fils, vat_fils, gross_fils,
           part_id, supplied_by, source_line_id, unit_ids_json, details, unit, condition, no_return)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newId(), cnId, i, line.kind, line.description, qty, line.unit_price_fils, line.discount_pct, tt.netFils, tt.vatFils, tt.grossFils,
          line.part_id, line.supplied_by, line.id, JSON.stringify(back), line.details ?? null, line.unit ?? null, line.condition,
          stays && line.kind === "part" && line.part_id && line.supplied_by === "garage" && (line.part_stocked || kit.length) ? 1 : 0],
      );
      // Back on the shelf: the part, or a kit's parts (as the kit was when sold).
      const returns = input.returnToStock && !stays && line.kind === "part" && line.part_id && line.supplied_by === "garage"
        ? line.part_stocked ? [{ partId: line.part_id, qty }] : kit.map((c) => ({ partId: c.partId, qty: c.qty * qty }))
        : [];
      for (const r of returns) {
        if (!db.get<{ stocked: number }>("SELECT stocked FROM parts WHERE id = ?", [r.partId])?.stocked) continue;
        const cost = costTakenFor(db, inv.id, r.partId) ?? db.get<{ c: number }>("SELECT avg_cost_fils AS c FROM parts WHERE id = ?", [r.partId])!.c;
        postMovement(db, { partId: r.partId, qty: r.qty, reason: "adjust", unitCostFils: cost, documentId: cnId, note: `Returned on ${number}`, userId: user.id });
      }
    });
    db.run("UPDATE documents SET net_fils = ?, vat_fils = ?, gross_fils = ? WHERE id = ?", [net, vat, gross, cnId]);
    recomputeInvoiceMoney(db, inv.id);
    // Paid more than is now owed: take the excess back off the invoice, newest payments first, as customer credit.
    releaseOverpayment(db, inv.id, user.id);
    audit(db, {
      action: "credit_note.issue", entity: "document", entityId: cnId, userId: user.id,
      after: { creditNote: number, invoice: inv.number, reason: input.reason, amountFils: gross },
    });
    return cnId;
  }

  /**
   * A tax credit note against an issued invoice, created and issued in one step. Paid beyond what's now owed, the
   * excess is taken back off the invoice (negative allocations) and becomes the customer's credit; stocked parts
   * go back on the shelf unless the garage says not.
   */
  app.post<{ Params: { id: string } }>("/api/documents/:id/credit-notes", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "credit_notes.issue");
    const input = creditNoteSchema.parse(req.body ?? {});
    const check = () => {
      const inv = getDoc(req.params.id);
      if (!inv) throw notFound("Document not found");
      if (inv.type !== "invoice" || inv.status === "draft") throw badRequest("Only issued invoices can have a credit note");
      refuseCancelled(inv);
      if (input.date) {
        const invDay = inv.doc_date ?? dubaiDate(inv.issued_at!);
        if (input.date < invDay) throw badRequest(`A credit note can't be dated before its invoice (${formatDay(invDay)})`);
        checkInvoiceDay(input.date);
      }
      checkNoReturn(inv, input);
      return { inv, lines: creditLines(inv, input.lines) };
    };
    check();
    const reserved = await reserveNumber(numbers, "credit_note");
    const id = db.tx(() => issueCreditNote(check().inv, input, user, reserved));
    return { document: full(id, user) };
  });

  /**
   * Records a print of an issued invoice, so the second and later prints say COPY. Prints are rows of their own
   * (an issued invoice is never changed, and prints on two PCs add up). Anything else isn't counted.
   */
  app.post<{ Params: { id: string } }>("/api/documents/:id/prints", async (req) => {
    const user = sessionUser(db, req);
    return db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireDocView(user, d.type as DocType);
      if (!((d.type === "invoice" && d.status !== "draft") || d.type === "credit_note")) return { count: 0 };
      db.run("INSERT INTO document_prints (id, document_id, user_id, printed_at) VALUES (?, ?, ?, ?)", [newId(), d.id, user.id, now()]);
      return { count: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_prints WHERE document_id = ?", [d.id])!.n };
    });
  });

  app.post<{ Params: { id: string } }>("/api/documents/:id/payments", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payments.record");
    const input = paymentSchema.parse(req.body);
    // A payment dated back into a locked period of the books (or before they start) is refused.
    if (input.paidAt) {
      if (Date.parse(input.paidAt) > Date.now() + 120_000) throw badRequest("The payment date can't be in the future");
      checkNotLocked(db, dubaiDate(input.paidAt));
    }
    // The invoice screen's "Record payment": a receipt allocated wholly to this invoice.
    const check = () => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      if (d.type !== "invoice" || !["issued", "part_paid"].includes(d.status)) throw badRequest("Payments can only be taken on issued, unpaid invoices");
      refuseCancelled(d);
      if (input.amountFils > d.gross_fils - d.credited_fils - d.paid_fils) throw badRequest("Payment is more than the balance due");
      return d;
    };
    check();
    const reserved = await reserveNumber(numbers, "receipt");
    db.tx(() => {
      const d = check();
      const { series, seq } = takeNumber(db, "receipt", reserved, numbers);
      const t = now();
      const receiptId = newId();
      db.run(
        `INSERT INTO receipts (id, series, seq, number, customer_id, amount_fils, method, reference, cheque_date, received_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        [receiptId, series, seq, formatNumberOf("receipt", seq, series, prefixOf(getSettings(db), "receipt")), d.customer_id, input.amountFils,
          input.method, input.reference, input.paidAt ?? t, user.id, t],
      );
      db.run("INSERT INTO receipt_allocations (id, receipt_id, document_id, amount_fils, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
        newId(), receiptId, d.id, input.amountFils, user.id, t,
      ]);
      recomputeInvoiceMoney(db, d.id);
      db.run("UPDATE documents SET updated_at = ? WHERE id = ?", [t, d.id]);
      const customer = db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [d.customer_id])!.name;
      audit(db, {
        action: "receipt.create", entity: "receipt", entityId: receiptId, userId: user.id,
        after: { receipt: formatNumberOf("receipt", seq, series, prefixOf(getSettings(db), "receipt")), customer, amountFils: input.amountFils, allocations: [{ document: d.number, amountFils: input.amountFils }] },
      });
    });
    return { document: full(req.params.id, user) };
  });
  // ── Promo codes on a draft document ─────────────────────────────────────────────────────────────────────────────
  const currentLines = (docId: string): LineWrite[] =>
    db.all<LineRow>("SELECT * FROM document_lines WHERE document_id = ? ORDER BY position", [docId]).map((l) => ({
      kind: l.kind as LineInput["kind"], description: l.description, qty: l.qty, unitPriceFils: l.unit_price_fils, discountPct: l.discount_pct,
      partId: l.part_id, suppliedBy: l.supplied_by as LineInput["suppliedBy"], poLineId: l.po_line_id, unitIds: unitIdsOf(l), kitJson: l.kit_json ?? null,
      details: l.details ?? null, unit: l.unit ?? null, condition: l.condition, declined: !!l.declined,
    }));

  app.post<{ Params: { id: string } }>("/api/documents/:id/promo", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const { code } = z.object({ code: z.string().trim().min(1, "Type the code").max(30) }).parse(req.body);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (!linesEditable(d)) throw conflict(`${d.number} can no longer be edited`);
      if (d.discount_kind) throw conflict("Remove the discount first: a document has a promo code or a discount, not both");
      const r = findCode(db, code);
      if (!r) throw badRequest(`No such code: ${code.toUpperCase()}`);
      const lines = currentLines(d.id);
      const { baseFils, baseNetFils } = promoShares(lines, { kind: r.kind, value: r.value, appliesTo: r.applies_to }, !!d.prices_include_vat);
      if (!baseFils) throw badRequest(`${r.code} applies to ${r.applies_to === "labour" ? "labour" : "parts"}, and there's none on ${d.number}`);
      const problem = codeProblem(db, r, d, baseNetFils);
      if (problem) throw badRequest(`${r.code}: ${problem}`);
      db.run("UPDATE documents SET promo_code = ?, promo_kind = ?, promo_value = ?, promo_applies = ?, promo_override_by = NULL WHERE id = ?", [r.code, r.kind, r.value, r.applies_to, d.id]);
      writeLines(d.id, lines, user.id);
    });
    return { document: full(req.params.id, user) };
  });

  app.delete<{ Params: { id: string } }>("/api/documents/:id/promo", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (!linesEditable(d)) throw conflict(`${d.number} can no longer be edited`);
      db.run("UPDATE documents SET promo_code = NULL, promo_kind = NULL, promo_value = NULL, promo_applies = NULL, promo_override_by = NULL WHERE id = ?", [d.id]);
      writeLines(d.id, currentLines(d.id), user.id);
    });
    return { document: full(req.params.id, user) };
  });

  // ── Overall discount on a document that can still change ───────────────────────────────────────────────────────
  app.put<{ Params: { id: string } }>("/api/documents/:id/discount", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    const input = discountSchema.parse(req.body);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (!linesEditable(d) || d.type === "credit_note") throw conflict(`${d.number} can no longer be edited`);
      if (d.promo_code) throw conflict("Remove the promo code first: a document has a promo code or a discount, not both");
      const lines = currentLines(d.id);
      const { pct, limit } = discountShare(d, lines, { kind: input.kind, value: input.value, appliesTo: "all" });
      const above = needsConfirmation(pct, limit);
      if (above && !(input.confirmed && input.remark)) {
        throw badRequest(`A discount above ${limit}% needs the confirmation ticked and a remark`);
      }
      const t = now();
      db.run(
        `UPDATE documents SET discount_kind = ?, discount_value = ?, discount_confirmed_by = ?, discount_confirmed_at = ?, discount_remark = ?,
           discount_confirmed_pct = ?, updated_at = ? WHERE id = ?`,
        [input.kind, input.value, above ? user.id : null, above ? t : null, above ? input.remark! : null, above ? pct : null, t, d.id],
      );
      writeLines(d.id, lines, user.id);
      if (above) audit(db, { action: "discount.confirm", entity: "document", entityId: d.id, after: { document: d.number, pct, remark: input.remark }, userId: user.id });
    });
    return { document: full(req.params.id, user) };
  });

  app.delete<{ Params: { id: string } }>("/api/documents/:id/discount", async (req) => {
    const user = sessionUser(db, req);
    requireSomeDocEdit(user);
    db.tx(() => {
      const d = getDoc(req.params.id);
      if (!d) throw notFound("Document not found");
      requireAction(user, docAction(d.type, "edit"));
      refuseCancelled(d);
      if (!linesEditable(d)) throw conflict(`${d.number} can no longer be edited`);
      db.run(
        `UPDATE documents SET discount_kind = NULL, discount_value = NULL, discount_confirmed_by = NULL, discount_confirmed_at = NULL, discount_remark = NULL,
           discount_confirmed_pct = NULL, updated_at = ? WHERE id = ?`,
        [now(), d.id],
      );
      writeLines(d.id, currentLines(d.id), user.id);
    });
    return { document: full(req.params.id, user) };
  });

  // ── Cancel: the record stays, marked cancelled with a remark (rules in cancel.ts) ─────────────────────────────────
  app.get<{ Params: { id: string } }>("/api/documents/:id/cancel-check", async (req) => {
    const user = sessionUser(db, req);
    const d = getDoc(req.params.id);
    if (!d) throw notFound("Document not found");
    requireDocView(user, d.type);
    return cancelCheck(db, d.id, user);
  });

  /**
   * Cancel and re-issue: the corrected draft copy of a cancelled invoice (call inside db.tx, once it is cancelled — a
   * job card has one live invoice), with its number reserved beforehand. Same customer, vehicle, job card, lines still
   * charged (`stillCharged`, taken before its credit note), prices, discount or promo code, LPO and notes; dated the day it's issued. It holds the money its credit note freed
   * (what was paid on it, as far as the customer still has it: an opening balance still owed takes it first).
   */
  function correctedDraft(old: DocRow, paidFils: number, lines: LineWrite[], user: SessionUser, reserved: Reserved | null): string {
    const heldFils = Math.min(paidFils, availableCreditFils(db, old.customer_id));
    const job = old.source_id && getDoc(old.source_id)?.type === "jobcard" ? old.source_id : null;
    const id = insertDoc(user, {
      type: "invoice", customerId: old.customer_id, vehicleId: old.vehicle_id, odometer: old.odometer, notes: old.notes, sourceId: job,
      pricesIncludeVat: !!old.prices_include_vat, reissueOf: old.id, heldFils,
    }, lines, reserved);
    db.run(
      `UPDATE documents SET lpo_number = ?, driver_name = ?, driver_phone = ?, discount_kind = ?, discount_value = ?, discount_confirmed_by = ?,
         discount_confirmed_at = ?, discount_remark = ?, discount_confirmed_pct = ?, promo_code = ?, promo_kind = ?, promo_value = ?, promo_applies = ?
         WHERE id = ?`,
      [old.lpo_number, old.driver_name, old.driver_phone, old.discount_kind, old.discount_value, old.discount_confirmed_by, old.discount_confirmed_at,
        old.discount_remark, old.discount_confirmed_pct, old.promo_code, old.promo_kind, old.promo_value, old.promo_applies, id],
    );
    // Its discount or promo code spread over the lines again, as on the invoice it corrects (the promo code is checked
    // again when it's issued: the cancelled invoice, fully credited, no longer counts as a use).
    if (old.discount_kind || old.promo_code) writeLines(id, lines, user.id);
    audit(db, {
      action: "document.reissue", entity: "document", entityId: id, userId: user.id,
      after: { document: getDoc(id)!.number, reissueOf: old.number, heldFils },
    });
    return id;
  }

  /**
   * An issued invoice's lines as still charged: each line's quantity less what earlier credit notes credited, lines
   * credited in full left out; tyres and batteries those credit notes took back aren't named any more. The credit note
   * that cancelled it doesn't count (re-issuing a cancelled invoice again copies what it charged before that).
   */
  function stillCharged(inv: DocRow): LineWrite[] {
    const notes = db.all<{ id: string }>(
      "SELECT id FROM documents WHERE type = 'credit_note' AND status = 'issued' AND source_id = ? AND (? IS NULL OR created_at <> ?)",
      [inv.id, inv.cancelled_at, inv.cancelled_at],
    ).map((r) => r.id);
    const credited = new Map<string, number>();
    const back = new Set<string>();
    for (const cl of notes.length
      ? db.all<{ source_line_id: string | null; qty: number; unit_ids_json: string }>(
        `SELECT source_line_id, qty, unit_ids_json FROM document_lines WHERE document_id IN (${notes.map(() => "?").join(", ")})`, notes,
      )
      : []) {
      if (cl.source_line_id) credited.set(cl.source_line_id, (credited.get(cl.source_line_id) ?? 0) + cl.qty);
      for (const u of JSON.parse(cl.unit_ids_json || "[]") as string[]) back.add(u);
    }
    const ids = db.all<{ id: string; qty: number }>("SELECT id, qty FROM document_lines WHERE document_id = ? ORDER BY position", [inv.id]);
    return currentLines(inv.id).flatMap((l, i) => {
      const qty = Math.round((ids[i]!.qty - (credited.get(ids[i]!.id) ?? 0)) * 1000) / 1000;
      if (qty <= 0) return [];
      return [{ ...l, qty, unitIds: (l.unitIds ?? []).filter((u) => !back.has(u)).slice(0, Math.floor(qty)) }];
    });
  }

  /** An invoice credited in full already: a corrected draft would charge nothing. */
  const nothingToReissue = (inv: DocRow) => `Everything on ${inv.number} has already been credited: there's nothing to re-issue`;

  /**
   * Why a cancelled invoice can't be re-issued again (as a new corrected draft) now, or null when it can: it was issued,
   * and has no corrected draft open and no corrected invoice issued.
   */
  function reissueRefusal(old: DocRow): string | null {
    if (old.type !== "invoice") return "Only invoices are re-issued";
    if (!old.cancelled_at) return `${old.number} isn't cancelled: cancel it and re-issue`;
    if (old.cancelled_from === "draft") return `${old.number} was cancelled as a draft: there's nothing to re-issue`;
    const draft = db.get<{ number: string }>(
      "SELECT number FROM documents WHERE reissue_of = ? AND type = 'invoice' AND status = 'draft' AND cancelled_at IS NULL", [old.id],
    );
    if (draft) return `${old.number} already has a corrected draft ${draft.number}`;
    const issued = db.get<{ number: string }>(
      "SELECT number FROM documents WHERE reissue_of = ? AND type = 'invoice' AND status <> 'draft' ORDER BY created_at DESC, rowid DESC LIMIT 1", [old.id],
    );
    if (issued) return `${old.number} was already re-issued as ${issued.number}`;
    if (!stillCharged(old).length) return nothingToReissue(old);
    // Its job card has another live invoice (one invoice per job card at a time).
    const other = old.source_id
      ? db.get<{ number: string }>("SELECT number FROM documents WHERE source_id = ? AND type <> 'credit_note' AND cancelled_at IS NULL", [old.source_id])
      : undefined;
    if (other) return `${other.number} is already the invoice for this job card`;
    return null;
  }

  /**
   * Re-issue a cancelled invoice again: a corrected draft cancelled earlier left it without one. Same copy as cancel and
   * re-issue, holding nothing (the money became the customer's ordinary credit when that draft was cancelled: Use
   * credit puts it against the new one).
   */
  app.post<{ Params: { id: string } }>("/api/documents/:id/reissue", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "invoices.edit");
    const check = () => {
      const old = getDoc(req.params.id);
      if (!old) throw notFound("Document not found");
      const refused = reissueRefusal(old);
      if (refused) throw badRequest(refused);
      return old;
    };
    check();
    const reserved = await reserveNumber(numbers, "invoice");
    const id = db.tx(() => {
      const old = check();
      return correctedDraft(old, 0, stillCharged(old), user, reserved);
    });
    return { id };
  });

  app.post<{ Params: { id: string } }>("/api/documents/:id/cancel", async (req) => {
    const user = sessionUser(db, req);
    const input = cancelSchema.parse(req.body);
    // An issued invoice is cancelled with a credit note for what's left on it: its number is reserved first (and not at
    // all when everything is credited already).
    assertCancellable(db, req.params.id, user);
    // (by quantity left on its lines, so free parts still go back on the shelf)
    const inv = getDoc(req.params.id)!;
    const issuedInvoice = inv.type === "invoice" && inv.status !== "draft";
    const credit = issuedInvoice && creditLeft(inv).length > 0;
    // Cancel and re-issue (paid or not): a corrected draft copy holds the money; every part stays with the car (the
    // copy charges for them again), so noReturnLineIds is ignored. Making the copy needs Invoices Edit.
    const reissue = issuedInvoice && input.money === "reissue";
    if (reissue) {
      requireAction(user, "invoices.edit");
      if (!stillCharged(inv).length) throw badRequest(nothingToReissue(inv));
    }
    // Parts left on the car must be lines of the invoice (before any number is taken).
    if (issuedInvoice && !reissue) checkNoReturn(inv, { noReturnLineIds: input.noReturnLineIds } as CreditNoteInput);
    // What happens to the money paid on an issued invoice (an unpaid one has none: `money` is ignored for it).
    // All the rules run before any number is reserved.
    let refund: z.infer<typeof refundSchema> | null = null;
    if (issuedInvoice && inv.paid_fils > 0 && !reissue) {
      if (!input.money) throw badRequest(`Choose what happens to the ${formatAED(inv.paid_fils)} paid`);
      const info = cancelCheck(db, inv.id, user).creditNote!;
      if (input.money === "credit" && info.walkIn) throw badRequest("A walk-in customer can't be left with credit: refund it or move it to a corrected invoice");
      if (input.money === "refund") {
        requireAction(user, "payments.record");
        if (!input.refund) throw badRequest("Enter the refund amount, method and date");
        refund = input.refund;
        if (refund.amountFils > info.refundableFils) throw badRequest(`You can refund up to ${formatAED(info.refundableFils)}`);
        if (info.walkIn && refund.amountFils < info.refundableFils) throw badRequest(`A walk-in customer can't be left with credit: refund all ${formatAED(info.refundableFils)}`);
        if (refund.date > dubaiDate(now())) throw badRequest("The payment date can't be in the future");
        if (refund.date < info.invoiceDate) throw badRequest(`A refund can't be dated before its invoice (${formatDay(info.invoiceDate)})`);
        checkNotLocked(db, refund.date);
      }
    }
    // A corrected draft holding money: it becomes the old invoice's customer's credit, or is refunded now (a walk-in is
    // always refunded: never left with credit). The refund is linked to the invoice the draft corrects.
    const held = inv.type === "invoice" && inv.status === "draft" && inv.reissue_of ? cancelCheck(db, inv.id, user).held : null;
    if (held) {
      if (input.money === "refund") {
        requireAction(user, "payments.record");
        if (!input.refund) throw badRequest("Enter the refund amount, method and date");
        refund = input.refund;
        if (refund.amountFils > held.refundableFils) throw badRequest(`You can refund up to ${formatAED(held.refundableFils)}`);
        if (held.walkIn && refund.amountFils < held.refundableFils) throw badRequest(`A walk-in customer can't be left with credit: refund all ${formatAED(held.refundableFils)}`);
        if (refund.date > dubaiDate(now())) throw badRequest("The payment date can't be in the future");
        if (refund.date < held.invoiceDate) throw badRequest(`A refund can't be dated before ${held.oldNumber} (${formatDay(held.invoiceDate)})`);
        checkNotLocked(db, refund.date);
      } else if (held.walkIn && held.refundableFils > 0) {
        throw badRequest(`A walk-in customer can't be left with credit: refund the ${formatAED(held.refundableFils)} held for it`);
      }
    }
    const reserved = credit ? await reserveNumber(numbers, "credit_note") : null;
    const refundReserved = refund ? await reserveNumber(numbers, "receipt") : null;
    const draftReserved = reissue ? await reserveNumber(numbers, "invoice") : null;
    let refundId: string | null = null;
    const correctedId = db.tx(() => {
      // What was paid on it before its credit note frees the money (a re-issue holds that for the corrected draft).
      const paidFils = getDoc(req.params.id)!.paid_fils;
      // What the copy charges: what's still charged on it before its credit note credits the rest.
      const copy = reissue ? stillCharged(getDoc(req.params.id)!) : [];
      const noReturnLineIds = reissue
        ? db.all<{ id: string }>("SELECT id FROM document_lines WHERE document_id = ? AND kind = 'part'", [inv.id]).map((l) => l.id)
        : input.noReturnLineIds;
      const made = cancelDocument(db, req.params.id, input, user,
        () => credit ? issueCreditNote(getDoc(req.params.id)!, { reason: input.remark, returnToStock: true, noReturnLineIds }, user, reserved) : null,
        refund && !held ? () => (refundId = recordReceipt(db, numbers, {
          customerId: inv.customer_id, amountFils: -refund.amountFils, method: refund.method, reference: null, receivedAt: timeForDay(refund.date, now()),
          reason: input.remark, documentId: inv.id,
        }, user, refundReserved)) : undefined,
        reissue ? () => correctedDraft(getDoc(req.params.id)!, paidFils, copy, user, draftReserved) : undefined);
      // The draft's held money is credit again once it's cancelled: the refund comes out of that.
      if (refund && held) {
        const old = getDoc(inv.reissue_of!)!;
        refundId = recordReceipt(db, numbers, {
          customerId: old.customer_id, amountFils: -refund.amountFils, method: refund.method, reference: null, receivedAt: timeForDay(refund.date, now()),
          reason: input.remark, documentId: old.id,
        }, user, refundReserved);
      }
      return made;
    });
    // The refund's receipt, for its voucher.
    return { document: full(req.params.id, user), correctedId, refundId };
  });

  return { full };
}
