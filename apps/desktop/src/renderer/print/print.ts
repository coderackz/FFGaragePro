import type { Settings } from "@ffgp/shared";
import { toast } from "sonner";
import { post } from "../lib/api";
import type { DocumentFull, Garage, PurchaseOrder, Receipt, Statement } from "../lib/types";
import { renderBonusVoucherHtml, renderDocumentHtml, renderPayslipsHtml, renderSettlementHtml, type SettlementLetter, renderPurchaseOrderHtml, renderReceiptHtml, renderRefundVoucherHtml, renderStatementHtml, type BonusVoucher, type Payslip } from "./templates";

/** Prints or saves a document. An issued invoice's prints are counted: the second and later ones say COPY. */
export async function printDocument(doc: DocumentFull, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  const counted = (doc.type === "invoice" && doc.status !== "draft") || doc.type === "credit_note";
  // If the print can't be counted (offline main computer, an old server), still print; COPY if printed before.
  const copy = counted
    ? await post<{ count: number }>(`/api/documents/${doc.id}/prints`).then((r) => r.count > 1, () => (doc.printCount ?? 0) > 0)
    : false;
  return printHtml(renderDocumentHtml(doc, garage, settings, { copy }), `${doc.number} - ${doc.customer.name}`, mode);
}

/** An estimate or job card as a proforma invoice. Not counted: it isn't a tax document. */
export function printProforma(doc: DocumentFull, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderDocumentHtml(doc, garage, settings, { proforma: true }), `Proforma ${doc.number} - ${doc.customer.name}`, mode);
}

export function printPurchaseOrder(po: PurchaseOrder, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderPurchaseOrderHtml(po, garage, settings), `${po.number} - ${po.supplier?.name ?? "Request"}`, mode);
}

export function printReceipt(r: Receipt, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderReceiptHtml(r, garage, settings), `${r.number} - ${r.customerName}`, mode);
}

/** The voucher a customer signs for a refund. */
export function printRefundVoucher(r: Receipt, garage: Garage, settings: Settings, mode: "pdf" | "print" = "print"): Promise<void> {
  return printHtml(renderRefundVoucherHtml(r, garage, settings), `Refund voucher ${r.number} - ${r.customerName}`, mode);
}

export function printStatement(
  s: Statement, customer: Parameters<typeof renderStatementHtml>[1], garage: Garage, settings: Settings, range: { from: string; to: string }, mode: "pdf" | "print",
): Promise<void> {
  return printHtml(renderStatementHtml(s, customer, garage, settings, range), `Statement ${range.from} to ${range.to} - ${customer.name}`, mode);
}

export async function printHtml(html: string, title: string, mode: "pdf" | "print"): Promise<void> {
  const bridge = window.ffgp;
  if (bridge) {
    if (mode === "pdf") {
      const safeName = title.replace(/[\\/:*?"<>|]+/g, " ").trim();
      const path = await bridge.savePdf(html, `${safeName}.pdf`);
      if (path) toast.success("PDF saved", { description: path });
    } else {
      await bridge.print(html);
    }
    return;
  }
  // Browser fallback (development): print from a hidden frame.
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
  frame.srcdoc = html;
  document.body.appendChild(frame);
  await new Promise((r) => (frame.onload = r));
  frame.contentWindow?.print();
  setTimeout(() => frame.remove(), 60_000);
}

export function printPayslips(slips: Payslip[], garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderPayslipsHtml(slips, garage, settings), `Payslips ${slips[0]?.month ?? ""}`, mode);
}

export function printBonusVoucher(v: BonusVoucher, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderBonusVoucherHtml(v, garage, settings), `Cash bonus ${v.month}`, mode);
}

export function printSettlement(s: SettlementLetter, garage: Garage, settings: Settings, mode: "pdf" | "print"): Promise<void> {
  return printHtml(renderSettlementHtml(s, garage, settings), `Final settlement - ${s.name}`, mode);
}

