import type { Action, AddressParts, DocType, LineCondition, LineKind, RolePermissions } from "@ffgp/shared";
export type { Contact } from "@ffgp/shared";

/** The signed-in user, as `/api/me` gives them. */
export interface User {
  id: string; name: string; username: string;
  /** The role id. */
  role: string;
  /** The role's name; null when the role was removed (deleted on another PC). */
  roleName: string | null;
  owner: boolean;
  /** What the role allows. */
  permissions: Action[];
  maxDiscountPct: number;
}
/** A user as Settings → Users & roles lists them (`/api/users`). */
export interface UserRow { id: string; name: string; username: string; role: string; active: boolean; createdAt: string }
/** A PC's backup folder and newest backup (filled by the main process). */
export interface BackupStatus { folder: string; folderOk: boolean; last: string | null; keepDays: number }

export interface Garage { name: string; trn: string | null; address: string | null; addressParts?: AddressParts; phone: string | null; email: string | null; vatRateBp: number }

export interface Customer {
  id: string; kind: "individual" | "company"; name: string; phone: string | null; email: string | null; trn: string | null;
  address: string | null; addressParts?: AddressParts; notes: string | null; createdAt: string; plates?: string[];
  /** In a search: the one vehicle of theirs found by its plate or VIN. */
  foundPlate?: string | null;
  creditAllowed?: boolean; creditLimitFils?: number; termsDays?: number | null; discountPct?: number; lpoRequired?: boolean;
  openingBalanceFils?: number; openingBalanceDate?: string | null;
  /** Archived (hidden from lists and pickers, history kept); on the customer's own page: whether it has history, and the open estimates and job cards. */
  archivedAt?: string | null; hasHistory?: boolean; openWork?: string[];
  /** Where the account stands: owed (negative = in credit), past due, unallocated payments, over the credit limit. */
  balanceFils?: number; overdueFils?: number; creditFils?: number; openingDueFils?: number; overLimit?: boolean;
  /** A walk-in (counter) customer: never left holding credit after a cancel. */
  walkIn?: boolean;
  /** Credit less what's held for corrected drafts (what Use credit and Refund can use), the held part, and (on the customer's own page) the drafts holding it. */
  availableCreditFils?: number; heldCreditFils?: number; heldFor?: { id: string; number: string; heldFils: number }[];
}
export interface Vehicle {
  id: string; customerId: string; plate: string; make: string | null; model: string | null; year: number | null; vin: string | null;
  engine?: string | null; colour: string | null; odometer: number | null; createdAt: string; customerName?: string;
  archivedAt?: string | null; hasHistory?: boolean; openWork?: string[];
  /** Which Mulkiya photos are saved. */
  mulkiya?: { front: boolean; back: boolean };
}

export interface EstimateApproval { at: string; via: string; byName: string | null; note: string | null; recordedBy: string | null; signature?: string | null }
/** An estimate's latest signing link (the token itself is shown only when it is made). */
export interface SigningLink { createdAt: string; createdBy: string | null; expiresAt: string; state: "open" | "signed" | "voided" | "expired" | "changed"; signedAt: string | null; signedName: string | null }
export interface DocLine {
  id?: string; kind: LineKind; description: string; qty: number; unitPriceFils: number; discountPct: number;
  /** Estimates: the client declined it (listed, counts nothing). */
  declined?: boolean;
  /** Estimate part lines, for those who see costs: vendors' prices for it on the job card's request. */
  vendorPrices?: { name: string; unitCostFils: number }[];
  /** Labour and other lines: the work in detail, printed under the title. */
  details?: string | null;
  /** What the quantity counts (Pc, Box, Hr…). */
  unit?: string | null;
  netFils?: number; vatFils?: number; grossFils?: number;
  /** This line's share of the document's promo discount (set by the server). */
  promoFils?: number;
  partId?: string | null; partNo?: string | null; partStocked?: boolean | null; partOnHand?: number | null; partUnit?: string | null;
  suppliedBy?: "garage" | "fleetfix"; poLineId?: string | null; orderStatus?: "requested" | "on_order" | "received" | null; receivedQty?: number | null;
  purchaseOrderId?: string | null; purchaseOrderNumber?: string | null; costFils?: number | null;
  /** Set in the editor when a part was just picked: its shelf count before this line takes any. */
  pickedOnHand?: number;
  /** Tyres and batteries tracked one by one: the units this line fits. */
  unitIds?: string[];
  units?: { id: string; code: string; kind?: "dot" | "serial"; warrantyEnds: string | null }[];
  partTracking?: "none" | "dot" | "serial";
  partIsKit?: boolean;
  /** A credit note's line whose part stayed on the car (credited, not taken back). */
  noReturn?: boolean;
  /** Used: bought for this job, never stocked. The rest is set by the server once it's bought. */
  condition?: LineCondition;
  purchasedOn?: string | null; warrantyDays?: number | null; warrantyUntil?: string | null;
}
export interface UnchargedPurchase { poLineId: string; partId: string | null; description: string; condition: LineCondition; qty: number; costFils?: number }
/** A used line on an open job card whose purchase isn't recorded yet. */
export interface UsedPartToBuy { documentId: string; documentNumber: string; position: number; description: string; qty: number; customerName: string; plate: string | null }
/** A tyre or battery tracked one by one. */
export interface StockUnit {
  id: string; partId?: string; code: string; status?: "in_stock" | "fitted" | "returned" | "written_off"; receivedAt?: string; fittedAt?: string | null;
  warrantyEnds: string | null; documentId?: string | null; documentNumber?: string | null; unitCostFils?: number;
  partNo?: string; partName?: string; customerName?: string | null; vehiclePlate?: string | null;
}
export interface Payment { id: string; amountFils: number; method: string; reference: string | null; paidAt: string; createdBy: string | null; receiptNumber?: string; receiptId?: string }
export interface DocRef { id: string; number: string; type: DocType; issuedAt?: string | null }

export interface Cancelled { at: string; byName: string | null; remark: string }
/** What cancelling a document would do (GET /api/documents/:id/cancel-check). */
export interface CancelCheck {
  allowed: boolean; reason: string | null;
  parts: { lineId: string; description: string; qty: number }[];
  ordered: { poNumber: string; supplier: string; description: string; qty: number }[];
  requestsToCancel: number; linked: string | null;
  /**
   * An issued invoice: what its credit note credits, what's paid on it, the most that can be refunded in the same
   * action, how it was last paid, whether the customer is walk-in, and its date (a refund can't be dated before it).
   */
  creditNote: {
    creditFils: number; paidFils: number; leavesCreditFils: number; refundableFils: number; lastMethod: string | null; walkIn: boolean; invoiceDate: string;
  } | null;
  /**
   * A corrected draft holding money: it becomes the old invoice's customer's credit when the draft is cancelled (as much
   * of it as they still have, `refundableFils`); a walk-in is refunded that instead (dated no earlier than that invoice).
   */
  held?: {
    heldFils: number; refundableFils: number; customerName: string; walkIn: boolean; oldNumber: string; invoiceDate: string; lastMethod: string | null;
  } | null;
  /** An issued invoice: its shelf parts that go back on the shelf unless unticked. */
  invoiceParts: { lineId: string; description: string; qty: number }[];
  writeOff: { fils: number; bought: { description: string; qty: number }[] } | null;
}

export interface DocumentFull {
  /** Set once it's cancelled: when, by whom and why. A cancelled document is read-only. */
  cancelled?: Cancelled | null;
  /** A note on a cancelled document about its linked record; the credit note that cancelled an invoice. */
  linkedCancelled?: string | null; cancelledBy?: { creditNote: string } | null;
  /**
   * Cancel and re-issue: the cancelled invoice a corrected one corrects (and its customer), the corrected invoice this
   * one was re-issued as, the money held for a corrected draft, and what issuing that draft will move on the shelf
   * (qty > 0 off it, < 0 back on it).
   */
  reissueOf?: { id: string; number: string; customerId: string; customerName: string } | null;
  reissuedAs?: { id: string; number: string; cancelled: boolean } | null;
  heldFils?: number;
  stockChanges?: { partId: string; name: string; qty: number }[];
  /** A cancelled invoice that can be re-issued again (POST /api/documents/:id/reissue) by this user. */
  canReissue?: boolean;
  id: string; type: DocType; number: string; status: string; odometer: number | null; notes: string | null; issuedAt: string | null;
  createdAt: string; updatedAt: string; createdBy: string | null; editable: boolean;
  /** Dates the garage chose (YYYY-MM-DD): its own date (a draft invoice's is blank: the day it's issued), a job card's promised date, an estimate's valid-until. */
  docDate?: string | null; promisedDate?: string | null; validUntil?: string | null;
  /** Prices were typed including VAT (fixed when the document was created). */
  pricesIncludeVat: boolean;
  /** Times an issued invoice has been printed (the 2nd print onwards says COPY). */
  printCount?: number;
  dueDate?: string | null; lpoNumber?: string | null;
  /** Job cards: the driver who gets "vehicle received/ready" messages. */
  driverName?: string | null; driverPhone?: string | null;
  /** A credit note's reason. */
  reason?: string | null;
  /** Invoices: issued credit notes against it, and what's still owed after them and payments. */
  creditedFils?: number; owedFils?: number; customerBalanceFils?: number;
  creditNotes?: { id: string; number: string; grossFils: number }[];
  /**
   * An issued credit note: what can still be refunded against it, and its refunds so far (with the refund made when its
   * invoice was cancelled). A cancelled invoice: the refunds made for it since.
   */
  refundableFils?: number; refunds?: { id: string; number: string; amountFils: number; method: string }[];
  customer: Customer; vehicle: Vehicle | null; source: DocRef | null; derived: DocRef | null;
  lines: DocLine[];
  /** Estimates: the version (EST-00012-1 is 1), the client's approval as recorded, the job card it's for, earlier versions. */
  revision?: number;
  approval?: EstimateApproval | null;
  signingLink?: SigningLink | null;
  /** A job card's last QC check. */
  qc?: { result: "passed" | "failed"; at: string | null; note: string | null; by: string | null } | null;
  forJob?: { id: string; number: string } | null;
  versions?: { revision: number; number: string; createdAt: string; approvedVia: string | null; approvedAt: string | null }[];
  /** Job cards: their estimate. */
  estimate?: { id: string; number: string; status: string; approval: EstimateApproval | null } | null;
  /** Bought for this job but not on its lines (cost only for roles that see costs). */
  uncharged?: UnchargedPurchase[];
  totals: { netFils: number; vatFils: number; grossFils: number }; paidFils: number; balanceFils: number; payments: Payment[];
  partsCostFils?: number; marginFils?: number; costPending?: boolean; uncostedLines?: number;
  promo?: { code: string; kind: "percent" | "amount"; value: number; appliesTo: "all" | "labour" | "parts"; discountFils: number } | null;
  /** The overall discount (spread over the lines like a promo); not applied while a promo code is on the document. */
  discount?: {
    kind: "percent" | "amount"; value: number; discountFils: number; pct: number; applied: boolean;
    confirmedBy: string | null; confirmedAt: string | null; remark: string | null; needsConfirmation: boolean;
  } | null;
}
export interface DocumentSummary {
  id: string; type: DocType; number: string; status: string; customerName: string; plate: string | null; grossFils: number;
  paidFils: number; balanceFils: number; createdAt: string; issuedAt: string | null; dueDate?: string | null; creditedFils?: number;
  docDate?: string | null; cancelled?: Cancelled | null;
}

// ---- Inventory ----

export interface Part {
  id: string; partNo: string; name: string; brand: string | null; unit: string; stocked: boolean; sellPriceFils: number;
  onHand: number; reorderLevel: number; location: string | null; fits: string | null; active: boolean; lowStock: boolean;
  avgCostFils?: number; stockValueFils?: number;
  // The catalogue (inventory v2).
  categoryId?: string | null; categoryName?: string | null; attributes?: Record<string, string | number>;
  numbers?: { id?: string; number: string; kind: "oem" | "aftermarket" | "supplier" | "old"; brand: string | null }[];
  fitments?: { id?: string; make: string; model: string | null; yearFrom: number | null; yearTo: number | null; engine: string | null; note: string | null }[];
  packs?: { id?: string; name: string; size: number }[];
  supersededById?: string | null;
  supersededBy?: { id: string; partNo: string; name: string } | null;
  replaces?: { id: string; partNo: string; name: string }[];
  chain?: { id: string; partNo: string; name: string }[];
  /** Search results: which other number matched, whether it fits the job's vehicle, the replaced part it stands in for. */
  matchedBy?: string | null; fitsVehicle?: boolean; replacesPartNo?: string | null;
  // Tracked stock and kits (inventory v2, Part 2).
  tracking?: "none" | "dot" | "serial"; warrantyMonths?: number; isKit?: boolean; kitAvailable?: number | null;
  components?: { id?: string; partId: string; partNo: string; name: string; unit: string; qty: number; onHand: number }[];
  // Planning (Part 3): order up to, who from, how long it takes.
  maxLevel?: number; preferredSupplierId?: string | null; leadTimeDays?: number;
  /** Part 4: the supplier's core deposit per unit. */
  coreFils?: number;
}
export interface PartCategory {
  id: string; name: string; parentId: string | null; position: number;
  attributes: { key: string; label: string; type: "text" | "number" | "choice"; unit?: string | null; options?: string[] }[];
}
export interface StockMovement {
  id: string; qty: number; reason: "receive" | "job" | "invoice" | "adjust" | "opening"; note: string | null; createdAt: string;
  createdBy: string | null; documentId: string | null; documentNumber: string | null; purchaseOrderId: string | null;
  purchaseOrderNumber: string | null; unitCostFils?: number;
}
export interface Supplier {
  id: string; name: string; trn: string | null; phone: string | null; email: string | null; address: string | null; addressParts?: AddressParts; notes: string | null;
  isFleetfix: boolean;
  termsDays?: number; openingBalanceFils?: number; openingBalanceDate?: string | null;
  /** For those who pay suppliers: what we owe (negative = an advance), what's overdue, the advance. */
  balanceFils?: number; overdueFils?: number; advanceFils?: number;
}

export interface PoLine {
  id?: string; partId: string | null; partNo?: string | null; stocked?: boolean | null; partOnHand?: number | null; description: string; qty: number; receivedQty?: number;
  jobDocumentId: string | null; jobDocumentNumber?: string | null; unitCostFils?: number; netFils?: number;
  /** Bought in packs: qty and unitCostFils are still in the part's unit. */
  packName?: string | null; packSize?: number | null; packCostFils?: number | null; partTracking?: "none" | "dot" | "serial";
  /** The part's core deposit per unit (charged with the delivery, owed back). */
  coreFils?: number;
  /** Still on its job card (a part taken off the job card after it was requested isn't). */
  onJob?: boolean;
  requestedAt?: string | null;
  /** Requested for a job and on this order, but never ordered from the vendor: it reached the order after it was placed. */
  late?: boolean;
  condition?: "new" | "used";
  /** Typed, new, nothing received, its job still open: "Add to catalogue" can make it a catalogue part. */
  linkable?: boolean;
}
export interface GoodsReceipt {
  id: string; supplierInvoiceNo: string | null; supplierInvoiceDate: string | null; netFils: number; vatFils: number; grossFils: number;
  createdAt: string; createdBy: string | null;
  /** The day the parts arrived. */
  receivedDate?: string | null;
}
export interface PurchaseOrder {
  id: string; number: string; status: string; version: number; notes: string | null; createdAt: string; updatedAt: string; createdBy: string | null;
  /** The day it was ordered (blank on a draft: the day it's sent) and when the parts are expected. */
  orderDate?: string | null; expectedDate?: string | null;
  /** Every line is a used part bought for a job. */
  usedPart?: boolean;
  /** Null: a job card's request, its vendor not chosen yet. */
  supplier: Supplier | null; editable: boolean;
  /** Changed after it was sent, its vendor not told yet. */
  changedSinceSent?: boolean;
  lines: PoLine[]; netFils?: number; receipts?: GoodsReceipt[];
  /** A request: the buyer asks vendors for prices, then orders. */
  request?: boolean;
  job?: RequestJob | null;
  quotes?: Quote[];
  messages?: Message[];
}
export interface RequestJob {
  id: string; number: string;
  /** Its estimate: ordering work not approved yet asks first. */
  estimate?: { number: string; status: string } | null;
  vehicle: { id: string; plate: string; make: string | null; model: string | null; year: number | null; engine: string | null; vin: string | null; mulkiya: { front: boolean; back: boolean } } | null;
}
/** A vendor asked for prices on a request; prices for those who see costs (null: they don't have it). */
export interface Quote {
  supplierId: string; name: string; phone: string | null; email: string | null; askedAt: string | null;
  /** Parts requested after this vendor was last sent the request: they haven't seen them. */
  notSent?: string[];
  prices?: { poLineId: string; unitCostFils: number | null }[];
}
export interface PartsRequest {
  id: string; number: string; createdAt: string; jobDocumentId: string | null; jobDocumentNumber: string | null;
  vehicle: { plate: string; make: string | null; model: string | null; year: number | null } | null; lineCount: number; asked: number; priced: number;
  /** Parts not yet sent to every vendor asked. */
  notSent?: number;
}
/** Ordered from a request but not sent to the vendor yet. */
export interface UnsentOrder { id: string; number: string; supplierName: string; lineCount: number; createdAt: string; jobDocumentNumber: string | null }
/** A part that reached an order after it was placed, never ordered from the vendor. */
export interface LatePart { poLineId: string; purchaseOrderId: string; purchaseOrderNumber: string; supplierName: string; description: string; qty: number; jobDocumentNumber: string | null }
export interface BuyerList { requests: PartsRequest[]; unsent: UnsentOrder[]; late: LatePart[] }
export interface PurchaseOrderSummary {
  id: string; number: string; status: string; supplierId: string | null; supplierName: string | null; lineCount: number; usedPart?: boolean; changedSinceSent?: boolean; createdAt: string; netFils?: number;
  orderDate?: string | null; expectedDate?: string | null;
}

/** A payment from a customer and what it was put against (Settings Part 2). */
export interface ReceiptAllocation { id: string; documentId: string; number: string; amountFils: number; createdAt: string }
export interface Receipt {
  id: string; number: string; customerId: string; customerName: string; amountFils: number; method: string; reference: string | null;
  chequeDate: string | null; receivedAt: string; createdBy: string | null; allocations: ReceiptAllocation[]; allocatedFils: number; unallocatedFils: number;
  /** A refund: why, and the invoice or credit note it's for. */
  reason?: string | null; documentId?: string | null; documentNumber?: string | null;
}

export type AgingBucket = "current" | "1-30" | "31-60" | "61-90" | "90+";
export interface LedgerRow {
  date: string; kind: "opening" | "invoice" | "credit_note" | "transfer" | "receipt"; number: string; description: string; debitFils: number; creditFils: number; balanceFils: number;
}
export interface Statement { openingFils: number; rows: LedgerRow[]; closingFils: number; aging: Record<AgingBucket, number>; creditFils: number }

/** A message in the log: an email (queued → sent / failed) or a WhatsApp message opened on a PC. */
export interface Message {
  id: string; customerId: string | null; contactId: string | null; documentId: string | null; receiptId: string | null;
  event: string; channel: "email" | "whatsapp"; recipient: string; subject: string | null; body: string;
  status: "queued" | "sending" | "sent" | "failed" | "opened"; attempts: number; nextAttemptAt: string | null; error: string | null;
  senderPlace: string | null; createdBy: string | null; createdAt: string; sentAt: string | null; fileName: string | null;
  /** WhatsApp Business API: what Meta reported back. */
  delivery?: "delivered" | "read" | null;
  /** To a vendor, about this order or request. */
  purchaseOrderId?: string | null; supplierId?: string | null;
}

/** A role as Users & roles lists it (`/api/roles`). */
export interface RoleRow { id: string; name: string; permissions: RolePermissions; maxDiscountPct: number; builtIn: string | null; owner: boolean; userCount: number }
