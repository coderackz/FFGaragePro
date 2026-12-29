import { BUILT_IN_ROLES, formatAED, formatDay, OWNER_ROLE_ID } from "@ffgp/shared";

export interface AuditEntry {
  id: string;
  action: string;
  entity: string;
  entityId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  user: string | null;
  device: string | null;
  createdAt: string;
}

export const SECTION_NAMES: Record<string, string> = {
  payroll: "Payroll",
  profile: "Garage details",
  garage: "Garage details",
  documents: "Documents & printing",
  numbering: "Numbering",
  tax: "Tax",
  pricing: "Pricing",
  inventory: "Inventory",
  security: "Security",
  credit: "Customers & credit",
};

const FIELD_NAMES: Record<string, string> = {
  name: "Garage name", trn: "VAT TRN", address: "Address", phone: "Phone", email: "Email",
  tradeLicence: "Trade licence", emirate: "Emirate", bankName: "Bank", accountName: "Account name", iban: "IBAN",
  logo: "Logo", stamp: "Stamp", signature: "Signature", paper: "Paper", letterheadTopMm: "Letterhead space (mm)", terms: "Invoice terms",
  warranty: "Warranty line", estimateValidDays: "Estimates valid for (days)", showPartNumbers: "Show part numbers",
  showLabourHours: "Show labour hours", jobCardSignature: "Customer signature on job cards",
  estimatePrefix: "Estimate prefix", jobcardPrefix: "Job card prefix", invoicePrefix: "Invoice prefix", purchaseOrderPrefix: "Purchase order prefix",
  estimateStart: "Next estimate number", jobcardStart: "Next job card number", invoiceStart: "Next invoice number", purchaseOrderStart: "Next purchase order number",
  pricesIncludeVat: "Prices include VAT", returnPeriod: "VAT return period", firstPeriodStart: "First VAT period starts",
  labourRateFils: "Labour rate", partsMarkupPct: "Parts markup", discountConfirmAbovePct: "Confirm discounts above", belowZero: "Stock below zero", defaultReorderLevel: "Default reorder level",
  idleLockMinutes: "Lock screen after (minutes)", defaultTermsDays: "Default payment terms (days)", overLimit: "Over the credit limit",
  establishmentId: "MOHRE establishment ID", employerRoutingCode: "Employer's bank routing code", bonusInWps: "Bonus in WPS",
  gratuityDayRate: "Gratuity day rate", gratuityCap: "Gratuity cap", leaveBasis: "Leave not taken paid on", salaryDayRate: "Salary day rate",
  creditNotePrefix: "Credit note prefix", receiptPrefix: "Receipt prefix", creditNoteStart: "Next credit note number", receiptStart: "Next receipt number", role: "Role", active: "Active", passwordChanged: "Password",
};

/** Role names for the log: the Owner and the starter roles (a role the Owner made shows its id). */
const ROLE_NAMES: Record<string, string> = { [OWNER_ROLE_ID]: "Owner", ...Object.fromEntries(BUILT_IN_ROLES.map((r) => [r.id, r.name])) };

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function value(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "not set";
  if (v === "(image)") return "new image";
  if (typeof v === "boolean") return field === "passwordChanged" ? "changed" : v ? "Yes" : "No";
  if (field.endsWith("Fils") && typeof v === "number") return formatAED(v);
  if (field.endsWith("Pct") && typeof v === "number") return `${v}%`;
  if (field === "role" && typeof v === "string" && Object.hasOwn(ROLE_NAMES, v)) return ROLE_NAMES[v]!;
  if (typeof v === "string" && ["warn", "block", "approve", "plain", "letterhead", "quarterly", "monthly"].includes(v)) return capital(v);
  return String(v);
}

function changes(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  return Object.keys(after ?? {})
    .map((k) => (k === "passwordChanged" ? "Password changed" : `${FIELD_NAMES[k] ?? k}: ${value(k, before?.[k])} → ${value(k, after?.[k])}`))
    .join("; ");
}

/** One line in plain words for the activity log. */
export function describeAudit(e: AuditEntry): string {
  const after = e.after ?? {};
  switch (e.action) {
    case "settings.change":
      return `Changed ${SECTION_NAMES[e.entityId ?? ""] ?? "settings"} — ${changes(e.before, e.after)}`;
    case "discount.approve": {
      const lines = (after.lines as { discountPct: number }[] | undefined) ?? [];
      const top = Math.max(0, ...lines.map((l) => l.discountPct));
      return `Approved a ${top}% discount on ${after.document ?? "a document"}`;
    }
    case "user.create":
      return `Added user ${after.name} (${value("role", after.role)})`;
    case "user.update": {
      const { username, ...rest } = e.before ?? {};
      return `Changed user ${username ?? ""} — ${changes(rest, e.after)}`;
    }
    case "role.create":
      return `Added role ${after.name}`;
    case "role.update": {
      const was = e.before ?? {};
      const bits: string[] = [];
      if (after.name !== was.name) bits.push(`renamed from ${was.name}`);
      if (JSON.stringify(after.permissions) !== JSON.stringify(was.permissions)) bits.push("changed what it can do");
      if (after.maxDiscountPct !== was.maxDiscountPct) bits.push(`discount limit ${was.maxDiscountPct}% → ${after.maxDiscountPct}%`);
      return `Changed role ${after.name}${bits.length ? ` — ${bits.join("; ")}` : ""}`;
    }
    case "role.delete":
      return `Removed role ${(e.before ?? {}).name}`;
    case "discount.confirm":
      return `Gave a ${after.pct}% discount on ${after.document ?? "a document"}: ${after.remark ?? ""}`;
    case "document.dated":
      return `Issued ${after.document ?? "an invoice"} dated ${after.date ? formatDay(String(after.date)) : "earlier"}`;
    case "document.cancel":
      return `Cancelled ${after.number ?? "a document"}: ${after.remark ?? ""}`;
    case "document.reissue":
      return `Made ${after.document ?? "a corrected invoice"} to re-issue ${after.reissueOf ?? "a cancelled invoice"}`;
    case "credit.transfer":
      return `Moved ${formatAED(Number(after.amountFils ?? 0))} of credit from ${after.from} to ${after.to} for ${after.document ?? "a corrected invoice"}${after.approvedBy ? `, approved by ${after.approvedBy}` : ""}`;
    case "purchase_order.change": {
      const was = e.before ?? {};
      const items = (v: unknown) => ((v as { qty: number; description: string; unitCostFils: number }[] | undefined) ?? []).map((l) => `${l.qty} × ${l.description}`).join(", ") || "nothing";
      const bits: string[] = [];
      if (was.supplier !== after.supplier) bits.push(`supplier ${was.supplier} → ${after.supplier}`);
      if (items(was.lines) !== items(after.lines)) bits.push(`${items(was.lines)} → ${items(after.lines)}`);
      if (was.netFils !== after.netFils) bits.push(`total ${formatAED(Number(was.netFils ?? 0))} → ${formatAED(Number(after.netFils ?? 0))}`);
      if (was.notes !== after.notes) bits.push("notes");
      return `Changed ${after.number} after it was sent${bits.length ? ` — ${bits.join("; ")}` : ""}`;
    }
    case "credit.override":
      return `Approved going over the credit limit on ${after.document ?? "a document"}`;
    case "receipt.create": {
      const amount = Number(after.amountFils ?? 0);
      return amount < 0
        ? `Refunded ${after.receipt} to ${after.customer}: ${formatAED(-amount)}`
        : `Received ${after.receipt} from ${after.customer}: ${formatAED(amount)}`;
    }
    case "receipt.allocate": {
      const list = (after.allocations as { document: string; amountFils: number }[] | undefined) ?? [];
      const only = list.length === 1 ? list[0]! : null;
      if (only && only.amountFils > 0) return `Allocated ${formatAED(only.amountFils)} of ${after.receipt} to ${only.document}`;
      const parts = list.map((a) => (a.amountFils < 0 ? `took ${formatAED(-a.amountFils)} back off ${a.document}` : `${formatAED(a.amountFils)} to ${a.document}`));
      return `Allocated from ${after.receipt}: ${parts.join(", ")}`;
    }
    case "credit_note.issue":
      return `Issued ${after.creditNote} against ${after.invoice}: ${after.reason}`;
    case "job.start":
    case "job.ready_for_qc":
    case "job.qc_passed":
    case "job.qc_failed":
    case "job.reopen":
      return `${after.document ?? "A job card"}: ${after.step}${after.note ? ` — ${after.note}` : ""}`;
    case "estimate.link":
      return `Made a signing link for ${after.document ?? "an estimate"}`;
    case "estimate.signed":
      return `${after.document ?? "An estimate"} was signed online by ${after.name}`;
    case "backup.restore":
      return after.file ? `Restored a backup (${after.file})` : "Restored a backup";
    default:
      return e.action;
  }
}
