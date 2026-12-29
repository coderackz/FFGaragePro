import type { FastifyInstance } from "fastify";
import { applyAdvances } from "../payables/payments";
import { can, defaultPurchaseVat, docAction, dubaiDate, formatPoNumber, poLineNetFils, poLineTotalFils, prefixOf, poSchema, poUpdateSchema, receiveSchema, askVendorsSchema, orderRequestSchema, quotePricesSchema, requestPartSchema, requestPartsSchema, roundFils, usedPurchaseSchema, vendorMessageSchema } from "@ffgp/shared";
import { z } from "zod";
import { audit } from "../audit";
import { requireAction, sessionUser, type SessionUser } from "../auth";
import { newId, now, type Db } from "../db";
import { page, pageLimit } from "../paging";
import { badRequest, conflict, HttpError, notFound } from "../errors";
import { refuseCancelled } from "../cancel";
import { addUnits, checkIncomingCodes } from "../units";
import { checkSeller, resolveSeller, usedPartsToBuy } from "../used";
import { postMovement, reconcileDocumentStock, round3 } from "../stock";
import { orderPrice } from "../inventory/planning";
import type { DocumentOut } from "./documents";
import { getSettings } from "../settings";
import { reserveNumber, takeNumber, type NumberSource, type Reserved } from "../numbering";
import { garage } from "./setup";
import { queueMessage } from "../messages/outbox";
import { lateParts, openRequests, requestJob, requestQuotes, resolveVendor, unsentOrders, vendorMessages } from "../requests";

interface PoRow {
  /** Null: a request for a job card, its vendor not chosen yet. */
  id: string; seq: number; number: string; supplier_id: string | null; status: string; notes: string | null; net_fils: number; version: number;
  created_by: string | null; created_at: string; updated_at: string; job_document_id: string | null;
  /** Chosen dates (YYYY-MM-DD): when it was ordered (blank on a draft: the day it's sent) and when the parts are expected. */
  order_date: string | null; expected_date: string | null;
  /** Changed after it was sent, its vendor not told yet. */
  changed_at: string | null;
}
interface PoLineRow {
  id: string; po_id: string; position: number; part_id: string | null; description: string; qty: number; received_qty: number;
  unit_cost_fils: number; job_document_id: string | null; pack_name?: string | null; pack_size?: number | null; pack_cost_fils?: number | null;
  condition?: string; warranty_days?: number | null; requested_at?: string | null; ordered_at?: string | null;
}
type PoLineInput = z.infer<typeof poSchema>["lines"][number] & { id?: string };
type ReceiveInput = z.infer<typeof receiveSchema>;

const lineNet = (qty: number, costFils: number) => roundFils(qty * costFils);
/** A PO line's amount: packs × the pack price when it's priced per pack (see poLineNetFils). */
const poLineNet = (l: Pick<PoLineRow, "qty" | "unit_cost_fils" | "pack_size" | "pack_cost_fils">) =>
  poLineNetFils({ qty: l.qty, unitCostFils: l.unit_cost_fils, packSize: l.pack_size, packCostFils: l.pack_cost_fils });
/** A line priced per pack: its unit cost follows from the pack price (rounded to the fil). */
const withPackCost = (line: PoLineInput): PoLineInput =>
  line.packCostFils !== null && line.packSize ? { ...line, unitCostFils: Math.round(line.packCostFils / line.packSize) } : { ...line, packCostFils: null };

/** Documents that may still change. Issued invoices, converted job cards and cancelled documents are never touched. */
const EDITABLE_DOCS = `SELECT id FROM documents WHERE cancelled_at IS NULL AND NOT ((type = 'jobcard' AND status = 'converted') OR (type = 'invoice' AND status <> 'draft'))`;

export function purchaseRoutes(app: FastifyInstance, db: Db, docs: { full: DocumentOut }, numbers?: NumberSource, onQueued: () => void = () => {}): void {
  const getPo = (id: string) => db.get<PoRow>("SELECT * FROM purchase_orders WHERE id = ?", [id]);
  const poLines = (poId: string) => db.all<PoLineRow>("SELECT * FROM po_lines WHERE po_id = ? ORDER BY position", [poId]);
  const deliveriesOf = (poLineId: string) =>
    db.all<{ qty: number; unitCostFils: number }>("SELECT qty, unit_cost_fils AS unitCostFils FROM goods_receipt_lines WHERE po_line_id = ?", [poLineId]);
  /** Delivered at what each delivery cost; the rest at the line's price. */
  const lineTotal = (l: PoLineRow) =>
    poLineTotalFils({ qty: l.qty, unitCostFils: l.unit_cost_fils, packSize: l.pack_size, packCostFils: l.pack_cost_fils }, deliveriesOf(l.id));

  function nextPoNumber(reserved: Reserved | null): { series: string; seq: number; number: string } {
    const { series, seq } = takeNumber(db, "purchase_order", reserved, numbers);
    return { series, seq, number: formatPoNumber(seq, series, prefixOf(getSettings(db), "purchase_order")) };
  }

  function checkSupplier(id: string) {
    if (!db.get("SELECT 1 FROM suppliers WHERE id = ?", [id])) throw notFound("Supplier not found");
  }

  function checkLineRefs(line: PoLineInput) {
    if (line.partId && !db.get("SELECT 1 FROM parts WHERE id = ?", [line.partId])) throw badRequest("Part not found");
    if (line.jobDocumentId && !db.get("SELECT 1 FROM documents WHERE id = ?", [line.jobDocumentId])) throw badRequest("Job card not found");
  }

  /** Recomputes the PO total and bumps its version; every change to a PO ends here. */
  function updateNet(poId: string) {
    const net = poLines(poId).reduce((sum, l) => sum + lineTotal(l), 0);
    db.run("UPDATE purchase_orders SET net_fils = ?, version = version + 1, updated_at = ? WHERE id = ?", [net, now(), poId]);
  }

  /**
   * Why a PO line can't be linked to a catalogue part now (null: it can). Only a typed, new line with nothing received
   * yet: the books read the line's part when they post a delivery, so a line linked after it came in would reach
   * inventory with no stock behind it. A job it was bought for must still be changeable: an invoiced job never took it.
   */
  function linkable(line: PoLineRow, po: Pick<PoRow, "status">): { status: number; message: string } | null {
    if (line.part_id) return { status: 409, message: `${line.description} is already a catalogue part` };
    if ((line.condition ?? "new") === "used") return { status: 400, message: "Used parts don't join the catalogue" };
    if (po.status === "cancelled") return { status: 409, message: "This order is cancelled" };
    if (line.received_qty > 0) return { status: 409, message: `${line.description} has been received: add it from Parts, then count it in with Adjust stock` };
    // Its job card, or the draft invoice the job became (whose line carries this order line), can still change.
    const jobOpen = () => !!db.get(
      `SELECT 1 FROM documents WHERE id IN (${EDITABLE_DOCS}) AND (id = ? OR id IN (SELECT document_id FROM document_lines WHERE po_line_id = ?))`,
      [line.job_document_id, line.id],
    );
    if (line.job_document_id && !jobOpen()) {
      return { status: 409, message: `${line.description} was bought for a job that is invoiced or cancelled` };
    }
    return null;
  }

  /** Why a catalogue part can't be what a typed line becomes (null: it can): gone, no longer in use, or a kit. */
  function unlinkablePart(partId: string): string | null {
    const part = db.get<{ part_no: string; active: number; is_kit: number }>("SELECT part_no, active, is_kit FROM parts WHERE id = ?", [partId]);
    if (!part) return "Part not found";
    if (!part.active) return `${part.part_no} is no longer in use: make it active in Parts first`;
    if (part.is_kit) return `${part.part_no} is a kit: order the parts in it instead`;
    return null;
  }

  /**
   * Links a typed PO line to a catalogue part, and the job card lines waiting on it (typed, new, on a document that
   * can still change) to the same part; those jobs' stock is then reckoned again, so receiving adds what the job takes.
   */
  function linkPoLine(line: PoLineRow, partId: string, userId: string): void {
    const t = now();
    db.run("UPDATE po_lines SET part_id = ?, updated_at = ? WHERE id = ?", [partId, t, line.id]);
    const docIds = db.all<{ document_id: string }>(
      `SELECT DISTINCT document_id FROM document_lines WHERE po_line_id = ? AND kind = 'part' AND part_id IS NULL AND condition = 'new' AND document_id IN (${EDITABLE_DOCS})`,
      [line.id],
    ).map((r) => r.document_id);
    if (!docIds.length) return;
    db.run(
      `UPDATE document_lines SET part_id = ? WHERE po_line_id = ? AND kind = 'part' AND part_id IS NULL AND condition = 'new' AND document_id IN (${EDITABLE_DOCS})`,
      [partId, line.id],
    );
    for (const docId of docIds) {
      touchDocument(docId);
      reconcileDocumentStock(db, docId, userId);
    }
  }

  /** Unlinks job lines from PO lines, on documents that can still change only. */
  function unlinkJobs(poLineIdsSql: string, params: string[]) {
    db.run(`UPDATE document_lines SET po_line_id = NULL WHERE po_line_id IN (${poLineIdsSql}) AND document_id IN (${EDITABLE_DOCS})`, params);
  }

  /** A draft purchase order; with no vendor, a job card's request (`jobDocumentId`) waiting for the buyer to choose one. */
  function createPo(user: SessionUser, supplierId: string | null, notes: string | null, reserved: Reserved | null, jobDocumentId: string | null = null): string {
    if (supplierId) checkSupplier(supplierId);
    const { series, seq, number } = nextPoNumber(reserved);
    const id = newId();
    const t = now();
    db.run(
      `INSERT INTO purchase_orders (id, series, seq, number, supplier_id, status, notes, created_by, created_at, updated_at, job_document_id)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
      [id, series, seq, number, supplierId, notes, user.id, t, t, jobDocumentId],
    );
    return id;
  }

  /** Parts aren't expected before they were ordered. */
  function checkPoDates(orderDate: string | null, expected: string | null): void {
    if (orderDate && expected && expected < orderDate) throw badRequest("The expected date can't be before the order date");
  }

  /** This job card's open request (no vendor yet, not ordered), if there is one. */
  const openRequest = (docId: string) =>
    db.get<{ id: string }>("SELECT id FROM purchase_orders WHERE supplier_id IS NULL AND job_document_id = ? AND status = 'draft' ORDER BY created_at, rowid LIMIT 1", [docId]);

  const NO_VENDOR = "Choose the vendor first";

  /** A job card's line was linked to a purchase: a screen opened before that can't save over it unseen. */
  const touchDocument = (id: string) => db.run("UPDATE documents SET updated_at = ? WHERE id = ?", [now(), id]);

  /** A purchase's day: as typed (not later than today in Dubai), else today. */
  function purchaseDay(typed: string | undefined): string {
    const today = dubaiDate(now());
    if (typed && typed > today) throw badRequest("The purchase date can't be after today");
    return typed ?? today;
  }

  /** The VAT a purchase from this supplier starts at, when none was given. */
  function startingVat(supplierId: string, net: number): number {
    const s = db.get<{ trn: string | null; is_fleetfix: number }>("SELECT trn, is_fleetfix FROM suppliers WHERE id = ?", [supplierId])!;
    return defaultPurchaseVat(net, { trn: s.trn, isFleetfix: !!s.is_fleetfix }, garage(db)?.vat_rate_bp ?? 500);
  }

  function addLine(poId: string, input: PoLineInput, used?: { warrantyDays: number | null }): string {
    checkLineRefs(input);
    const line = withPackCost(input);
    const position = (db.get<{ n: number | null }>("SELECT MAX(position) AS n FROM po_lines WHERE po_id = ?", [poId])?.n ?? -1) + 1;
    const id = newId();
    const t = now();
    db.run(
      `INSERT INTO po_lines (id, po_id, position, part_id, description, qty, unit_cost_fils, job_document_id, pack_name, pack_size, pack_cost_fils, condition, warranty_days, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, poId, position, line.partId ?? null, line.description, line.qty, line.unitCostFils, line.jobDocumentId ?? null, line.packName ?? null, line.packSize ?? null, line.packCostFils ?? null,
        used ? "used" : "new", used?.warrantyDays ?? null, t, t],
    );
    return id;
  }

  /** Why an order's supplier and lines can't change now (null: they can): until its first delivery, sent or not. */
  function locked(po: PoRow, lines: Pick<PoLineRow, "received_qty">[]): string | null {
    if (po.status === "cancelled") return `${po.number} is cancelled`;
    if (!["draft", "sent"].includes(po.status) || lines.some((l) => l.received_qty > 0)) return `Part of ${po.number} has been received, so it can't be changed`;
    return null;
  }
  const changedSinceSent = (po: Pick<PoRow, "status" | "changed_at">) => po.status === "sent" && !!po.changed_at;

  /** An order as its vendor has it (dates aside: when parts are expected is often the vendor's own answer). */
  function asSent(id: string) {
    const po = getPo(id)!;
    return {
      number: po.number, supplier: po.supplier_id ? db.get<{ name: string }>("SELECT name FROM suppliers WHERE id = ?", [po.supplier_id])!.name : null, supplierId: po.supplier_id,
      netFils: poLines(id).reduce((sum, l) => sum + lineTotal(l), 0), notes: po.notes || null,
      lines: poLines(id).map((l) => ({ description: l.description, qty: l.qty, unitCostFils: l.unit_cost_fils, partId: l.part_id, pack: l.pack_name ?? null })),
    };
  }

  /** Replaces a PO's lines until its first delivery, keeping the ids of lines that stay so job cards stay linked. */
  function replaceLines(poId: string, lines: PoLineInput[], userId: string) {
    const existing = new Map(poLines(poId).map((l) => [l.id, l]));
    const keep = new Set<string>();
    lines.forEach((input, i) => {
      checkLineRefs(input);
      const line = withPackCost(input);
      if (line.id) {
        if (!existing.has(line.id)) throw badRequest("That line isn't on this purchase order");
        keep.add(line.id);
        db.run(
          `UPDATE po_lines SET position = ?, part_id = ?, description = ?, qty = ?, unit_cost_fils = ?, job_document_id = ?, pack_name = ?, pack_size = ?, pack_cost_fils = ?,
           updated_at = ? WHERE id = ?`,
          [i, line.partId ?? null, line.description, line.qty, line.unitCostFils, line.jobDocumentId ?? null, line.packName ?? null, line.packSize ?? null, line.packCostFils ?? null, now(), line.id],
        );
        // A typed line given a part: its job card's line gets the part too (as "Add to catalogue" does). One that can't
        // be linked (its job invoiced, a used part) keeps the part on this order only, as it always did.
        const before = existing.get(line.id)!;
        const saved = { ...before, job_document_id: line.jobDocumentId ?? null };
        if (!before.part_id && line.partId && !unlinkablePart(line.partId) && !linkable(saved, getPo(poId)!)) linkPoLine(saved, line.partId, userId);
      } else {
        const id = addLine(poId, line);
        db.run("UPDATE po_lines SET position = ? WHERE id = ?", [i, id]);
      }
    });
    for (const id of existing.keys()) {
      if (keep.has(id)) continue;
      unlinkJobs("?", [id]);
      if (db.get("SELECT 1 FROM document_lines WHERE po_line_id = ?", [id])) {
        throw conflict(`${existing.get(id)!.description} is on an invoiced job, so it can't be removed`);
      }
      // Vendors' prices for it go with it.
      db.run("DELETE FROM po_quote_prices WHERE po_line_id = ?", [id]);
      db.run("DELETE FROM po_lines WHERE id = ?", [id]);
    }
  }

  /** Records a delivery: a goods receipt, received quantities and costs, and stock for stocked parts. */
  function receive(po: PoRow, input: ReceiveInput, user: SessionUser) {
    if (po.status === "cancelled") throw conflict(`${po.number} is cancelled`);
    if (!po.supplier_id) throw conflict(NO_VENDOR);
    const lines = new Map(poLines(po.id).map((l) => [l.id, l]));
    const incoming = new Map<string, number>();
    for (const r of input.lines) {
      const line = lines.get(r.poLineId);
      if (!line) throw badRequest("That line isn't on this purchase order");
      const total = round3((incoming.get(r.poLineId) ?? 0) + r.qty);
      if (total > round3(line.qty - line.received_qty)) throw badRequest(`Receiving more than ordered for ${line.description}`);
      incoming.set(r.poLineId, total);
    }
    // Tyres and batteries: each one's DOT code or serial, checked before anything is written.
    const seenCodes = new Set<string>();
    const codes = input.lines.map((r) => {
      const line = lines.get(r.poLineId)!;
      return line.part_id ? checkIncomingCodes(db, line.part_id, r.qty, r.units, line.description, seenCodes) : r.units.length ? (() => { throw badRequest(`${line.description}: this line isn't a part`); })() : [];
    });
    // A part's core deposit (per unit) is part of the supplier's bill; it's owed back until the old unit returns.
    const cores = input.lines.map((r) => {
      const l = lines.get(r.poLineId)!;
      return r.coreFils ?? (l.part_id ? db.get<{ c: number }>("SELECT core_fils AS c FROM parts WHERE id = ?", [l.part_id])?.c ?? 0 : 0);
    });
    // Whole packs at the PO's price are packs × the pack price, like the PO itself.
    const net = input.lines.reduce((sum, r, i) => {
      const l = lines.get(r.poLineId)!;
      return sum + poLineNet({ qty: r.qty, unit_cost_fils: r.unitCostFils, pack_size: l.pack_size, pack_cost_fils: l.pack_cost_fils }) + roundFils(r.qty * cores[i]!);
    }, 0);
    const receiptId = newId();
    const t = now();
    const receivedDate = input.receivedDate ?? dubaiDate(t);
    if (receivedDate > dubaiDate(t)) throw badRequest("The received date can't be in the future");
    db.run(
      `INSERT INTO goods_receipts (id, po_id, supplier_invoice_no, supplier_invoice_date, net_fils, vat_fils, gross_fils, created_by, created_at, received_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [receiptId, po.id, input.supplierInvoiceNo ?? null, input.supplierInvoiceDate ?? null, net, input.vatFils, net + input.vatFils, user.id, t, receivedDate],
    );
    for (const [i, r] of input.lines.entries()) {
      const line = lines.get(r.poLineId)!;
      db.run("INSERT INTO goods_receipt_lines (id, receipt_id, po_line_id, qty, unit_cost_fils, core_fils) VALUES (?, ?, ?, ?, ?, ?)", [
        newId(), receiptId, line.id, r.qty, r.unitCostFils, cores[i]!,
      ]);
      line.received_qty = round3(line.received_qty + r.qty);
      // The line keeps its ordered price for what's still to come (an unpriced line takes the delivery's). Once all
      // in, it shows what was paid on average; a price other than the pack's leaves it priced per unit.
      const all = deliveriesOf(line.id);
      const doneQty = all.reduce((n, d) => n + d.qty, 0);
      const unitCost = line.received_qty >= line.qty
        ? Math.round(all.reduce((s, d) => s + d.qty * d.unitCostFils, 0) / doneQty)
        : line.unit_cost_fils === 0 ? r.unitCostFils : line.unit_cost_fils;
      const packCost = unitCost === line.unit_cost_fils ? line.pack_cost_fils ?? null : null;
      line.unit_cost_fils = unitCost;
      line.pack_cost_fils = packCost;
      db.run("UPDATE po_lines SET received_qty = ?, unit_cost_fils = ?, pack_cost_fils = ?, updated_at = ? WHERE id = ?", [line.received_qty, unitCost, packCost, t, line.id]);
      const stocked = line.part_id ? db.get<{ stocked: number }>("SELECT stocked FROM parts WHERE id = ?", [line.part_id])?.stocked : 0;
      if (line.part_id && stocked) {
        postMovement(db, { partId: line.part_id, qty: r.qty, reason: "receive", unitCostFils: r.unitCostFils, poLineId: line.id, userId: user.id });
        addUnits(db, line.part_id, codes[i]!, r.unitCostFils, line.id);
      }
    }
    const done = [...lines.values()].every((l) => l.received_qty >= l.qty);
    // Received without being sent (bought on the spot): ordered the day it came.
    db.run("UPDATE purchase_orders SET status = ?, order_date = COALESCE(order_date, ?), updated_at = ? WHERE id = ?", [done ? "received" : "part_received", receivedDate, t, po.id]);
    updateNet(po.id);
  }

  function full(id: string, user: SessionUser) {
    const po = getPo(id);
    if (!po) throw notFound("Purchase order not found");
    const showCost = can(user, "costs.view");
    const supplier = po.supplier_id
      ? db.get<{ id: string; name: string; trn: string | null; phone: string | null; email: string | null; address: string | null; is_fleetfix: number }>(
        "SELECT * FROM suppliers WHERE id = ?",
        [po.supplier_id],
      )!
      : null;
    const lines = db.all<PoLineRow & { part_no: string | null; stocked: number | null; job_number: string | null; tracking: string | null; core_fils: number | null; on_job: number; part_on_hand: number | null }>(
      `SELECT pl.*, p.part_no, p.stocked, p.tracking, p.core_fils, p.on_hand AS part_on_hand, d.number AS job_number,
         EXISTS (SELECT 1 FROM document_lines dl WHERE dl.po_line_id = pl.id) AS on_job FROM po_lines pl
       LEFT JOIN parts p ON p.id = pl.part_id LEFT JOIN documents d ON d.id = pl.job_document_id
       WHERE pl.po_id = ? ORDER BY pl.position`,
      [id],
    );
    const receipts = db.all<{
      id: string; supplier_invoice_no: string | null; supplier_invoice_date: string | null; received_date: string | null; net_fils: number; vat_fils: number;
      gross_fils: number; created_at: string; created_by_name: string | null;
    }>(
      "SELECT r.*, u.name AS created_by_name FROM goods_receipts r LEFT JOIN users u ON u.id = r.created_by WHERE r.po_id = ? ORDER BY r.created_at",
      [id],
    );
    const createdBy = po.created_by ? db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [po.created_by])?.name ?? null : null;
    return {
      id: po.id, number: po.number, status: po.status, version: po.version, notes: po.notes, createdAt: po.created_at, updatedAt: po.updated_at, createdBy,
      orderDate: po.order_date, expectedDate: po.expected_date,
      supplier: supplier && { id: supplier.id, name: supplier.name, trn: supplier.trn, phone: supplier.phone, email: supplier.email, address: supplier.address, isFleetfix: !!supplier.is_fleetfix },
      /** Its supplier, lines and notes can change until the first delivery. */
      editable: locked(po, lines) === null,
      changedSinceSent: changedSinceSent(po),
      /** A job card's request: no vendor yet; the buyer asks vendors for prices, then orders. */
      request: !po.supplier_id && po.status === "draft",
      job: requestJob(db, po.job_document_id),
      quotes: requestQuotes(db, po.id, showCost),
      messages: vendorMessages(db, po.id),
      usedPart: lines.length > 0 && lines.every((l) => l.condition === "used"),
      lines: lines.map((l) => ({
        id: l.id, partId: l.part_id, partNo: l.part_no, stocked: l.stocked === null ? null : !!l.stocked, partOnHand: l.part_id ? l.part_on_hand ?? null : null, description: l.description,
        qty: l.qty, receivedQty: l.received_qty, jobDocumentId: l.job_document_id, jobDocumentNumber: l.job_number, onJob: !!l.on_job,
        requestedAt: l.requested_at ?? null,
        /** Requested for a job, on an order with a vendor, never ordered: it reached the order after it was placed. */
        late: !!po.supplier_id && po.status !== "cancelled" && !!l.requested_at && !l.ordered_at && l.received_qty === 0,
        condition: l.condition ?? "new", warrantyDays: l.warranty_days ?? null, linkable: linkable(l, po) === null,
        packName: l.pack_name ?? null, packSize: l.pack_size ?? null, partTracking: l.part_id && l.stocked ? l.tracking ?? "none" : "none",
        ...(showCost ? { unitCostFils: l.unit_cost_fils, packCostFils: l.pack_cost_fils ?? null, netFils: lineTotal(l), coreFils: l.core_fils ?? 0 } : {}),
      })),
      ...(showCost
        ? {
            netFils: po.net_fils,
            receipts: receipts.map((r) => ({
              id: r.id, supplierInvoiceNo: r.supplier_invoice_no, supplierInvoiceDate: r.supplier_invoice_date, netFils: r.net_fils,
              vatFils: r.vat_fils, grossFils: r.gross_fils, createdAt: r.created_at, createdBy: r.created_by_name, receivedDate: r.received_date,
            })),
          }
        : {}),
    };
  }

  app.get<{ Querystring: { status?: string; supplierId?: string; limit?: string; q?: string; from?: string; to?: string; cancelled?: string } }>("/api/purchase-orders", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    const limit = pageLimit(req.query.limit);
    const { status, supplierId, from, to } = req.query;
    const q = req.query.q?.trim().toLowerCase();
    // The date the list shows: the order date, else the day it was made (in Dubai).
    const shown = "COALESCE(po.order_date, date(po.created_at, '+4 hours'))";
    const matching = `FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id
       WHERE (:status IS NULL OR po.status = :status) AND (:supplier IS NULL OR po.supplier_id = :supplier)
         AND (:hide = 0 OR po.status <> 'cancelled') AND (:from IS NULL OR ${shown} >= :from) AND (:to IS NULL OR ${shown} <= :to)
         AND (:q IS NULL OR lower(po.number) LIKE :q OR lower(COALESCE(s.name, '')) LIKE :q)`;
    const match = {
      status: status || null, supplier: supplierId || null, from: from || null, to: to || null, q: q ? `%${q}%` : null,
      hide: req.query.cancelled === "hide" && status !== "cancelled" ? 1 : 0,
    };
    const fetched = db.all<PoRow & { supplier_name: string | null; line_count: number; used_count: number }>(
      `SELECT po.*, s.name AS supplier_name, (SELECT COUNT(*) FROM po_lines WHERE po_id = po.id) AS line_count,
              (SELECT COUNT(*) FROM po_lines WHERE po_id = po.id AND condition = 'used') AS used_count
       ${matching} ORDER BY ${shown} DESC, po.created_at DESC, po.rowid DESC LIMIT :limit`,
      { ...match, limit: limit + 1 },
    );
    const { rows, more } = page(fetched, limit);
    const showCost = can(user, "costs.view");
    // Everything that matches, not only the rows sent; cancelled ones don't count.
    const total = db.get<{ n: number; net: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(po.net_fils), 0) AS net ${matching} AND po.status <> 'cancelled'`, match)!;
    return {
      total: { count: total.n, ...(showCost ? { amountFils: total.net } : {}) },
      purchaseOrders: rows.map((r) => ({
        id: r.id, number: r.number, status: r.status, supplierId: r.supplier_id, supplierName: r.supplier_name, lineCount: r.line_count,
        usedPart: r.line_count > 0 && r.used_count === r.line_count,
        changedSinceSent: changedSinceSent(r), createdAt: r.created_at, orderDate: r.order_date, expectedDate: r.expected_date, ...(showCost ? { netFils: r.net_fils } : {}),
      })),
      more,
    };
  });

  app.get<{ Params: { id: string } }>("/api/purchase-orders/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { purchaseOrder: full(req.params.id, user) };
  });

  app.post("/api/purchase-orders", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = poSchema.parse(req.body);
    const reserved = await reserveNumber(numbers, "purchase_order");
    const id = db.tx(() => {
      checkPoDates(input.orderDate ?? null, input.expectedDate ?? null);
      const poId = createPo(user, input.supplierId, input.notes, reserved);
      if (input.orderDate || input.expectedDate) {
        db.run("UPDATE purchase_orders SET order_date = ?, expected_date = ? WHERE id = ?", [input.orderDate ?? null, input.expectedDate ?? null, poId]);
      }
      for (const line of input.lines) addLine(poId, line);
      updateNet(poId);
      return poId;
    });
    return { purchaseOrder: full(id, user) };
  });

  app.patch<{ Params: { id: string } }>("/api/purchase-orders/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = poUpdateSchema.parse(req.body);
    db.tx(() => {
      const po = getPo(req.params.id);
      if (!po) throw notFound("Purchase order not found");
      if (input.version !== undefined && input.version !== po.version) {
        throw conflict(`${po.number} was changed on another PC. Reload it and try again.`);
      }
      const lines = poLines(po.id);
      const refused = input.lines || input.supplierId ? locked(po, lines) : null;
      if (refused) throw conflict(refused);
      const before = po.status === "sent" ? asSent(po.id) : null;
      if (input.supplierId && input.supplierId !== po.supplier_id) {
        if (!po.supplier_id) throw conflict("Order this request from a vendor instead");
        checkSupplier(input.supplierId);
        db.run("UPDATE purchase_orders SET supplier_id = ? WHERE id = ?", [input.supplierId, po.id]);
      }
      if (input.lines) {
        // Someone who can't see costs sends none: the lines keep theirs.
        const was = new Map(can(user, "costs.view") ? [] : lines.map((l) => [l.id, l]));
        replaceLines(po.id, input.lines.map((l) => {
          const old = l.id ? was.get(l.id) : undefined;
          return old ? { ...l, unitCostFils: old.unit_cost_fils, packCostFils: l.packSize && l.packSize === old.pack_size ? old.pack_cost_fils ?? null : null } : l;
        }), user.id);
        updateNet(po.id);
      }
      if (input.notes !== undefined) db.run("UPDATE purchase_orders SET notes = ? WHERE id = ?", [input.notes, po.id]);
      if (before) {
        const after = asSent(po.id);
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          db.run("UPDATE purchase_orders SET changed_at = ? WHERE id = ?", [now(), po.id]);
          audit(db, { action: "purchase_order.change", entity: "purchase_order", entityId: po.id, before, after, userId: user.id });
        }
      }
      if (input.orderDate !== undefined || input.expectedDate !== undefined) {
        const orderDate = input.orderDate ?? po.order_date;
        const expected = input.expectedDate !== undefined ? input.expectedDate : po.expected_date;
        checkPoDates(orderDate, expected);
        db.run("UPDATE purchase_orders SET order_date = ?, expected_date = ? WHERE id = ?", [orderDate, expected, po.id]);
      }
      if (input.status && input.status !== po.status) {
        if (input.status === "sent" && po.status !== "draft") throw conflict(`${po.number} has already been sent`);
        if (input.status === "sent" && !po.supplier_id) throw conflict(NO_VENDOR);
        if (input.status === "cancelled") {
          if (poLines(po.id).some((l) => l.received_qty > 0)) throw conflict(`Part of ${po.number} has been received, so it can't be cancelled`);
          unlinkJobs("SELECT id FROM po_lines WHERE po_id = ?", [po.id]);
        }
        db.run("UPDATE purchase_orders SET status = ? WHERE id = ?", [input.status, po.id]);
        if (input.status === "sent") db.run("UPDATE purchase_orders SET changed_at = NULL WHERE id = ?", [po.id]);
        // Sent without a chosen order date: ordered today.
        if (input.status === "sent") db.run("UPDATE purchase_orders SET order_date = COALESCE(order_date, ?) WHERE id = ?", [dubaiDate(now()), po.id]);
      } else if (input.status === "sent") {
        // Sent again, or its vendor told another way: nothing is left to tell them.
        if (!changedSinceSent(getPo(po.id)!)) throw conflict(`${po.number} has already been sent`);
        db.run("UPDATE purchase_orders SET changed_at = NULL WHERE id = ?", [po.id]);
      }
      updateNet(po.id);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  app.post<{ Params: { id: string } }>("/api/purchase-orders/:id/receive", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = receiveSchema.parse(req.body);
    db.tx(() => {
      const po = getPo(req.params.id);
      if (!po) throw notFound("Purchase order not found");
      receive(po, input, user);
      // An advance already paid to this supplier goes against the parts just received.
      applyAdvances(db, po.supplier_id!, user.id);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  /** "Add to catalogue" on a typed line: it becomes that part (and so do the job card lines waiting on it). */
  app.post<{ Params: { id: string; lineId: string } }>("/api/purchase-orders/:id/lines/:lineId/link", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const { partId } = z.object({ partId: z.string().uuid() }).parse(req.body);
    db.tx(() => {
      const po = getPo(req.params.id);
      if (!po) throw notFound("Purchase order not found");
      const line = poLines(po.id).find((l) => l.id === req.params.lineId);
      if (!line) throw notFound("That line isn't on this purchase order");
      const notPart = unlinkablePart(partId);
      if (notPart) throw badRequest(notPart);
      const refused = linkable(line, po);
      if (refused) throw new HttpError(refused.status, refused.message);
      linkPoLine(line, partId, user.id);
      updateNet(po.id);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  /**
   * Suggested orders made into draft purchase orders: one new draft per supplier, priced at the supplier's last
   * price (else the average cost). Returns the drafts made.
   */
  app.post("/api/inventory/suggested-orders", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const { lines } = z.object({
      lines: z.array(z.object({ partId: z.string().uuid(), supplierId: z.string().uuid(), qty: z.number().positive().max(100000) })).min(1, "Nothing to order").max(2000),
    }).parse(req.body);
    const bySupplier = new Map<string, typeof lines>();
    for (const l of lines) bySupplier.set(l.supplierId, [...(bySupplier.get(l.supplierId) ?? []), l]);
    const reserved: (Reserved | null)[] = [];
    for (let i = 0; i < bySupplier.size; i++) reserved.push(await reserveNumber(numbers, "purchase_order"));
    const made = db.tx(() => [...bySupplier.entries()].map(([supplierId, ls], i) => {
      checkSupplier(supplierId);
      const poId = createPo(user, supplierId, null, reserved[i] ?? null);
      for (const l of ls) {
        const p = db.get<{ name: string; part_no: string; stocked: number }>("SELECT name, part_no, stocked FROM parts WHERE id = ?", [l.partId]);
        if (!p) throw badRequest("Part not found");
        addLine(poId, { partId: l.partId, description: `${p.name} (${p.part_no})`, qty: l.qty, unitCostFils: orderPrice(db, l.partId, supplierId), jobDocumentId: null, packName: null, packSize: null, packCostFils: null });
      }
      updateNet(poId);
      return poId;
    }));
    return { purchaseOrders: made.map((id) => full(id, user)) };
  });

  /** A job card that parts can be requested for: open, not converted. */
  function requestableJob(documentId: string) {
    const doc = db.get<{ id: string; type: string; status: string; number: string; cancelled_at: string | null }>(
      "SELECT id, type, status, number, cancelled_at FROM documents WHERE id = ?", [documentId],
    );
    if (!doc) throw notFound("Document not found");
    if (doc.type !== "jobcard" || doc.status === "converted") throw badRequest("Parts can only be requested from an open job card");
    refuseCancelled(doc);
    return doc;
  }

  interface JobLine { id: string; kind: string; supplied_by: string; part_id: string | null; description: string; qty: number; po_line_id: string | null; condition: string; part_stocked: number | null; part_is_kit: number | null }
  const jobLines = (docId: string) => db.all<JobLine>(
    `SELECT dl.*, p.stocked AS part_stocked, p.is_kit AS part_is_kit FROM document_lines dl LEFT JOIN parts p ON p.id = dl.part_id
     WHERE dl.document_id = ? ORDER BY dl.position`, [docId],
  );

  /** Puts a job card's line on its open request (made now with `reserved` when there's none) and links it. */
  function requestLine(user: SessionUser, docId: string, line: JobLine, qty: number, reserved: Reserved | null) {
    const poId = openRequest(docId)?.id ?? createPo(user, null, null, reserved, docId);
    const poLineId = addLine(poId, {
      partId: line.part_id, description: line.description, qty, unitCostFils: 0, jobDocumentId: docId, packName: null, packSize: null, packCostFils: null,
    });
    db.run("UPDATE po_lines SET requested_at = ? WHERE id = ?", [now(), poLineId]);
    db.run("UPDATE document_lines SET po_line_id = ? WHERE id = ?", [poLineId, line.id]);
    updateNet(poId);
  }

  /**
   * "Request part" on a job-card line: it goes on this job card's request, an order with no vendor that the buyer
   * prices with vendors (a vendor sent by an older screen is ignored). "Already bought" (Owner/Accountant): bought and
   * received in one step from the shop chosen.
   */
  app.post("/api/purchase-requests", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("jobcard", "edit"));
    const input = requestPartSchema.parse(req.body);
    if (input.alreadyBought) {
      requireAction(user, "purchases.manage");
      if (input.unitCostFils === undefined) throw badRequest("Enter what the part cost");
    }
    // A number is only needed for a new order: bought now (its own), or the job card's first request.
    const needsPo = input.alreadyBought || !openRequest(input.documentId);
    const reserved = needsPo ? await reserveNumber(numbers, "purchase_order") : null;
    db.tx(() => {
      const doc = requestableJob(input.documentId);
      const line = db.get<JobLine>("SELECT *, NULL AS part_stocked, NULL AS part_is_kit FROM document_lines WHERE document_id = ? AND position = ?", [doc.id, input.position]);
      if (!line || line.kind !== "part" || line.supplied_by !== "garage") throw badRequest("Only parts the garage buys can be requested");
      if (line.condition === "used") throw badRequest("Use Buy used part");
      if (line.po_line_id) throw badRequest("This line is already requested");
      if (input.description !== undefined && input.description !== line.description) {
        throw conflict("This job card was changed on another PC. Reload it and try again.");
      }
      if (!input.alreadyBought) {
        requestLine(user, doc.id, line, input.qty, reserved);
        touchDocument(doc.id);
        return;
      }
      const supplierId = input.supplierId!;
      checkSupplier(supplierId);
      const poId = createPo(user, supplierId, null, reserved);
      const poLineId = addLine(poId, {
        partId: line.part_id, description: line.description, qty: input.qty, unitCostFils: input.unitCostFils!, jobDocumentId: doc.id,
        packName: null, packSize: null, packCostFils: null,
      });
      db.run("UPDATE document_lines SET po_line_id = ? WHERE id = ?", [poLineId, line.id]);
      touchDocument(doc.id);
      updateNet(poId);
      const net = lineNet(input.qty, input.unitCostFils!);
      const vatFils = input.vatFils ?? startingVat(supplierId, net);
      receive(getPo(poId)!, {
        receivedDate: purchaseDay(input.purchasedOn), supplierInvoiceNo: input.supplierInvoiceNo, supplierInvoiceDate: purchaseDay(input.purchasedOn), vatFils,
        lines: [{ poLineId, qty: input.qty, unitCostFils: input.unitCostFils!, units: input.units }],
      }, user);
    });
    return { document: docs.full(input.documentId, user) };
  });

  /** A line "Request parts" takes: a part the garage buys, new, not ordered, with a description, not shelf stock or a kit. */
  const toRequest = (l: JobLine) =>
    l.kind === "part" && l.supplied_by === "garage" && l.condition !== "used" && !l.po_line_id && l.description.trim() !== "" && !l.part_stocked && !l.part_is_kit;

  /** "Request parts" on a job card: every line still to request, on its request, at the line's quantity. */
  app.post("/api/purchase-requests/all", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, docAction("jobcard", "edit"));
    const { documentId } = requestPartsSchema.parse(req.body);
    requestableJob(documentId);
    if (!jobLines(documentId).some(toRequest)) throw badRequest("Nothing to request");
    const reserved = openRequest(documentId) ? null : await reserveNumber(numbers, "purchase_order");
    db.tx(() => {
      requestableJob(documentId);
      const lines = jobLines(documentId).filter(toRequest);
      if (!lines.length) throw badRequest("Nothing to request");
      for (const l of lines) requestLine(user, documentId, l, l.qty, reserved);
      touchDocument(documentId);
    });
    return { document: docs.full(documentId, user) };
  });

  /**
   * A message to a vendor about this order: asking for prices on a request (the vendor is then one of those asked), or
   * sending the order to its vendor (a draft is then sent). Email is queued; a WhatsApp chat opened on this PC is logged.
   */
  app.post<{ Params: { id: string } }>("/api/purchase-orders/:id/messages", { bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = vendorMessageSchema.parse(req.body);
    const message = db.tx(() => {
      const po = getPo(req.params.id);
      if (!po) throw notFound("Purchase order not found");
      if (po.status === "cancelled") throw conflict(`${po.number} is cancelled`);
      checkSupplier(input.supplierId);
      if (po.supplier_id && po.supplier_id !== input.supplierId) throw badRequest("That isn't this order's vendor");
      const t = now();
      if (!po.supplier_id) {
        db.run(
          `INSERT INTO po_quotes (id, po_id, supplier_id, asked_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET asked_at = excluded.asked_at, updated_at = excluded.updated_at`,
          [`${po.id}:${input.supplierId}`, po.id, input.supplierId, t, user.id, t, t],
        );
      } else if (po.status === "draft") {
        db.run("UPDATE purchase_orders SET status = 'sent', order_date = COALESCE(order_date, ?), updated_at = ? WHERE id = ?", [dubaiDate(t), t, po.id]);
        updateNet(po.id);
      } else if (po.changed_at) {
        db.run("UPDATE purchase_orders SET changed_at = NULL, updated_at = ? WHERE id = ?", [t, po.id]);
        updateNet(po.id);
      }
      return queueMessage(db, {
        event: po.supplier_id ? "purchase_order" : "parts_request", channel: input.channel, customerId: null, employeeId: null, contactId: null,
        documentId: null, receiptId: null, recipient: input.recipient, subject: input.subject, body: input.body, attachment: input.attachment, dedupeKey: null,
        poId: po.id, supplierId: input.supplierId,
      }, user.id);
    });
    if (message.status === "queued") onQueued();
    return { message, purchaseOrder: full(req.params.id, user) };
  });

  /** A job card's request as it stands: refused once it has a vendor or is no longer a draft. */
  function getRequest(id: string) {
    const po = getPo(id);
    if (!po) throw notFound("Purchase order not found");
    if (po.supplier_id || po.status !== "draft") throw conflict(`${po.number} isn't a request any more`);
    return po;
  }

  /** Requests waiting for a vendor, oldest first: nothing requested is forgotten. */
  app.get("/api/parts-requests", async (req) => {
    requireAction(sessionUser(db, req), "purchases.view");
    return { requests: openRequests(db), unsent: unsentOrders(db), late: lateParts(db) };
  });

  /** Vendors to ask for prices on a request (new ones are saved); asking one twice is the same vendor. */
  app.post<{ Params: { id: string } }>("/api/purchase-orders/:id/quotes", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const { vendors } = askVendorsSchema.parse(req.body);
    db.tx(() => {
      const po = getRequest(req.params.id);
      const t = now();
      for (const v of vendors) {
        const supplierId = resolveVendor(db, v);
        db.run("INSERT INTO po_quotes (id, po_id, supplier_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING", [
          `${po.id}:${supplierId}`, po.id, supplierId, user.id, t, t,
        ]);
      }
      db.run("UPDATE purchase_orders SET updated_at = ? WHERE id = ?", [t, po.id]);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  /** Vendors' prices on a request, per part (null: they don't have it). */
  app.put<{ Params: { id: string } }>("/api/purchase-orders/:id/quote-prices", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const { prices } = quotePricesSchema.parse(req.body);
    db.tx(() => {
      const po = getRequest(req.params.id);
      const lines = new Set(poLines(po.id).map((l) => l.id));
      const t = now();
      for (const p of prices) {
        const quoteId = `${po.id}:${p.supplierId}`;
        if (!db.get("SELECT 1 FROM po_quotes WHERE id = ?", [quoteId])) throw badRequest("Ask that vendor for prices first");
        if (!lines.has(p.poLineId)) throw badRequest("That line isn't on this request");
        db.run(
          `INSERT INTO po_quote_prices (id, quote_id, po_line_id, unit_cost_fils, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET unit_cost_fils = excluded.unit_cost_fils, updated_at = excluded.updated_at`,
          [`${quoteId}:${p.poLineId}`, quoteId, p.poLineId, p.unitCostFils, t, t],
        );
      }
      db.run("UPDATE purchase_orders SET updated_at = ? WHERE id = ?", [t, po.id]);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  /**
   * Orders a request: each vendor's chosen parts become that vendor's order (a draft until it's sent), at its price.
   * The request keeps its number for the vendor of the first part; other vendors get new numbers; parts not chosen
   * move to a new request to ask again.
   */
  app.post<{ Params: { id: string } }>("/api/purchase-orders/:id/order", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = orderRequestSchema.parse(req.body);
    /** Vendors in the order of their first part; each with its lines and prices. Refuses what can't be ordered. */
    const plan = () => {
      const po = getRequest(req.params.id);
      if (po.version !== input.version) throw conflict(`${po.number} was changed on another PC. Reload it and try again.`);
      const lines = poLines(po.id);
      const chosen = new Map<string, string>();
      for (const c of input.choices) {
        if (!lines.some((l) => l.id === c.poLineId)) throw badRequest("That line isn't on this request");
        chosen.set(c.poLineId, c.supplierId);
      }
      const groups = new Map<string, { line: PoLineRow; costFils: number }[]>();
      for (const line of lines) {
        const supplierId = chosen.get(line.id);
        if (!supplierId) continue;
        const price = db.get<{ unit_cost_fils: number | null }>("SELECT unit_cost_fils FROM po_quote_prices WHERE id = ?", [`${po.id}:${supplierId}:${line.id}`]);
        if (price?.unit_cost_fils == null) {
          const name = db.get<{ name: string }>("SELECT name FROM suppliers WHERE id = ?", [supplierId])?.name ?? "That vendor";
          throw badRequest(`${name} has no price for ${line.description}`);
        }
        groups.set(supplierId, [...(groups.get(supplierId) ?? []), { line, costFils: price.unit_cost_fils }]);
      }
      return { po, groups: [...groups.entries()], left: lines.filter((l) => !chosen.has(l.id)) };
    };
    const first = plan();
    const reserved: (Reserved | null)[] = [];
    for (let i = 1; i < first.groups.length + (first.left.length ? 1 : 0); i++) reserved.push(await reserveNumber(numbers, "purchase_order"));
    const ids = db.tx(() => {
      const { po, groups, left } = plan();
      if (groups.length + (left.length ? 1 : 0) - 1 > reserved.length) throw conflict(`${po.number} was changed on another PC. Reload it and try again.`);
      const t = now();
      const made: string[] = [];
      // Ordered (priced): marked so; a part reaching the order later without that mark is flagged as never ordered.
      const move = (poId: string, line: PoLineRow, position: number, costFils: number | null) =>
        db.run(
          `UPDATE po_lines SET po_id = ?, position = ?, unit_cost_fils = COALESCE(?, unit_cost_fils), pack_cost_fils = NULL,
             ordered_at = CASE WHEN ? IS NULL THEN NULL ELSE ? END, updated_at = ? WHERE id = ?`,
          [poId, position, costFils, costFils, t, t, line.id],
        );
      groups.forEach(([supplierId, ls], g) => {
        const poId = g === 0 ? po.id : createPo(user, supplierId, null, reserved.shift() ?? null, po.job_document_id);
        if (g === 0) db.run("UPDATE purchase_orders SET supplier_id = ?, updated_at = ? WHERE id = ?", [supplierId, t, po.id]);
        ls.forEach(({ line, costFils }, i) => move(poId, line, i, costFils));
        made.push(poId);
      });
      if (left.length) {
        const again = createPo(user, null, null, reserved.shift() ?? null, po.job_document_id);
        left.forEach((line, i) => move(again, line, i, null));
        made.push(again);
      }
      for (const id of made) updateNet(id);
      if (po.job_document_id) touchDocument(po.job_document_id);
      return made;
    });
    return { purchaseOrders: ids.map((id) => full(id, user)) };
  });

  /**
   * A part that reached an order after it was placed (requested on another computer meanwhile) goes back on its job
   * card's request, to be asked and ordered like any other.
   */
  app.post<{ Params: { id: string; lineId: string } }>("/api/purchase-orders/:id/lines/:lineId/request-again", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const lateLine = () => {
      const po = getPo(req.params.id);
      if (!po) throw notFound("Purchase order not found");
      const line = poLines(po.id).find((l) => l.id === req.params.lineId);
      if (!line) throw notFound("That line isn't on this purchase order");
      if (!po.supplier_id || po.status === "cancelled" || !line.requested_at || line.ordered_at || line.received_qty > 0) throw conflict(`${line.description} was ordered on ${po.number}`);
      if (!line.job_document_id) throw badRequest("That part isn't for a job card");
      requestableJob(line.job_document_id);
      return { po, line, job: line.job_document_id };
    };
    const first = lateLine();
    const reserved = openRequest(first.job) ? null : await reserveNumber(numbers, "purchase_order");
    db.tx(() => {
      const { po, line, job } = lateLine();
      const requestId = openRequest(job)?.id ?? createPo(user, null, null, reserved, job);
      const position = (db.get<{ n: number | null }>("SELECT MAX(position) AS n FROM po_lines WHERE po_id = ?", [requestId])?.n ?? -1) + 1;
      const t = now();
      db.run("DELETE FROM po_quote_prices WHERE po_line_id = ?", [line.id]);
      db.run(
        "UPDATE po_lines SET po_id = ?, position = ?, unit_cost_fils = 0, pack_cost_fils = NULL, requested_at = ?, ordered_at = NULL, updated_at = ? WHERE id = ?",
        [requestId, position, t, t, line.id],
      );
      updateNet(po.id);
      updateNet(requestId);
      touchDocument(job);
    });
    return { purchaseOrder: full(req.params.id, user) };
  });

  app.get("/api/used-parts-to-buy", async (req) => {
    requireAction(sessionUser(db, req), "purchases.view");
    return { items: usedPartsToBuy(db) };
  });

  /** "Buy used part": a used line of an open job card, bought for that job — its own purchase order, already received. */
  app.post("/api/used-purchases", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = usedPurchaseSchema.parse(req.body);
    const purchasedOn = purchaseDay(input.purchasedOn);
    // Everything that can refuse it runs before a number is taken (on a linked PC, from the cloud's series) and again inside.
    const usedLine = () => {
      const doc = db.get<{ id: string; type: string; status: string; number: string; cancelled_at: string | null }>(
        "SELECT id, type, status, number, cancelled_at FROM documents WHERE id = ?", [input.documentId],
      );
      if (!doc) throw notFound("Document not found");
      if (doc.type !== "jobcard" || doc.status === "converted") throw badRequest("Used parts are bought for an open job card");
      refuseCancelled(doc);
      const line = db.get<{ id: string; qty: number; description: string; condition: string; po_line_id: string | null }>(
        "SELECT id, qty, description, condition, po_line_id FROM document_lines WHERE document_id = ? AND position = ?", [doc.id, input.position],
      );
      if (!line || line.description.trim() !== input.description) throw conflict("This job card was changed on another PC. Reload it and try again.");
      if (line.condition !== "used") throw badRequest("Tick Used on this line first");
      if (line.po_line_id) throw badRequest("This part is already bought");
      if (round3(input.qty) < round3(line.qty)) throw badRequest(`Buy at least the ${line.qty} on the job card`);
      return line;
    };
    usedLine();
    checkSeller(db, input.seller, input.bill);
    const reserved = await reserveNumber(numbers, "purchase_order");
    db.tx(() => {
      const line = usedLine();
      const supplierId = resolveSeller(db, input.seller, input.bill);
      const poId = createPo(user, supplierId, null, reserved);
      const poLineId = addLine(poId, {
        partId: null, description: line.description, qty: input.qty, unitCostFils: input.unitCostFils, jobDocumentId: input.documentId,
        packName: null, packSize: null, packCostFils: null,
      }, { warrantyDays: input.warrantyDays });
      db.run("UPDATE document_lines SET po_line_id = ? WHERE id = ?", [poLineId, line.id]);
      touchDocument(input.documentId);
      updateNet(poId);
      receive(getPo(poId)!, {
        receivedDate: purchasedOn, supplierInvoiceNo: input.bill?.invoiceNo ?? null, supplierInvoiceDate: purchasedOn, vatFils: input.bill?.vatFils ?? 0,
        lines: [{ poLineId, qty: input.qty, unitCostFils: input.unitCostFils, units: [] }],
      }, user);
      // An advance already paid to this seller goes against it.
      applyAdvances(db, supplierId, user.id);
    });
    return { document: docs.full(input.documentId, user) };
  });
}
