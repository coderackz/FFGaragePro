export interface MoneyAccount { id: string; code: string; name: string; moneyKind: "cash" | "bank" | "card_clearing" | "cheques_in_hand"; balanceFils: number }
export interface BillLine { id: string; accountId: string; code: string; name: string; description: string; netFils: number; vat: "standard" | "none"; vatFils: number }
export type BillDisplayStatus = "draft" | "open" | "overdue" | "partially_paid" | "paid" | "void";
export interface Bill {
  id: string; supplierId: string; supplierName: string; supplierInvoiceNo: string; billDate: string; dueDate: string | null; effectiveDueDate: string; notes: string | null;
  netFils: number; vatFils: number; grossFils: number; paidFils: number; owedFils: number; status: "draft" | "posted" | "cancelled"; displayStatus: BillDisplayStatus;
  cancelReason: string | null; cancelledAt: string | null; lines: BillLine[]; revision: number; attachmentCount: number; createdAt: string; updatedAt: string;
}
export const BILL_STATUS_LABELS: Record<BillDisplayStatus, string> = {
  draft: "Draft", open: "Open", overdue: "Overdue", partially_paid: "Partly paid", paid: "Paid", void: "Void",
};
/** Several done at once: what was done, and what wasn't with why. */
export interface BulkResult { done: string[]; failed: { id: string; number: string; reason: string }[] }
export interface SupplierPayment {
  id: string; number: string; supplierId: string; supplierName: string; amountFils: number; method: string; paidFromAccountId: string; reference: string | null;
  chequeNo: string | null; chequeDate: string | null; paidAt: string; clearedAt: string | null; unallocatedFils: number;
  allocations: { allocationId: string; target: "bill" | "goods_receipt" | "opening"; id: string; number: string; amountFils: number }[];
  revision?: number; updatedAt?: string;
}
export interface OpenItem { target: "bill" | "goods_receipt" | "opening"; id: string; number: string; date: string; dueDate: string; grossFils: number; owedFils: number }
export interface Expense {
  id: string; number: string; date: string; accountId: string; accountName: string; description: string; netFils: number; vat: string; vatFils: number; grossFils: number;
  paidFromAccountId: string; paidFromName: string; payee: string | null; reference: string | null; hasPhoto: boolean;
  lines: { accountId: string; code: string; name: string; description: string; netFils: number; vat: "standard" | "none"; vatFils: number }[];
  revision: number; attachmentCount: number; createdAt: string; updatedAt: string;
}
export const METHOD_LABELS: Record<string, string> = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque" };
