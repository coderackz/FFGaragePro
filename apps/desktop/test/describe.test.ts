import { describe, expect, it } from "vitest";
import { describeAudit, type AuditEntry } from "../src/renderer/pages/settings/describe";

const entry = (e: Partial<AuditEntry>): AuditEntry => ({
  id: "1", action: "settings.change", entity: "settings", entityId: null, before: null, after: null, user: "Owner One", device: "FRONT-PC",
  createdAt: "2026-11-19T08:00:00.000Z", ...e,
});

describe("activity log in plain words", () => {
  it("settings changes name the section, field and values", () => {
    expect(describeAudit(entry({ entityId: "pricing", before: { labourRateFils: null }, after: { labourRateFils: 18000 } })))
      .toBe("Changed Pricing — Labour rate: not set → AED 180.00");
    expect(describeAudit(entry({ entityId: "inventory", before: { belowZero: "warn" }, after: { belowZero: "block" } })))
      .toBe("Changed Inventory — Stock below zero: Warn → Block");
    expect(describeAudit(entry({ entityId: "profile", before: { name: "A", phone: null }, after: { name: "B", phone: "04" } })))
      .toBe("Changed Garage details — Garage name: A → B; Phone: not set → 04");
  });

  it("a cancelled document says which and why", () => {
    expect(describeAudit(entry({ action: "document.cancel", entity: "document", after: { number: "JC-00001", remark: "Customer took the car away" } })))
      .toBe("Cancelled JC-00001: Customer took the car away");
  });

  it("credit moved to another customer names both", () => {
    expect(describeAudit(entry({ action: "credit.transfer", entity: "document", after: { document: "INV-00002", reissueOf: "INV-00001", from: "Gulf Fleet LLC", to: "Desert Motors LLC", amountFils: 10500 } })))
      .toBe("Moved AED 105.00 of credit from Gulf Fleet LLC to Desert Motors LLC for INV-00002");
  });

  it("a credit move someone approved names the approver", () => {
    expect(describeAudit(entry({ action: "credit.transfer", entity: "document", after: { document: "INV-00002", reissueOf: "INV-00001", from: "Gulf Fleet LLC", to: "Desert Motors LLC", amountFils: 10500, approvedBy: "Fatima" } })))
      .toBe("Moved AED 105.00 of credit from Gulf Fleet LLC to Desert Motors LLC for INV-00002, approved by Fatima");
  });

  it("images say so", () => {
    expect(describeAudit(entry({ entityId: "documents", before: { logo: null }, after: { logo: "(image)" } })))
      .toBe("Changed Documents & printing — Logo: not set → new image");
  });

  it("discounts, users and restores", () => {
    expect(describeAudit(entry({ action: "discount.approve", after: { document: "EST-00004", approvedBy: "Owner One", lines: [{ description: "Service", discountPct: 15 }] } })))
      .toBe("Approved a 15% discount on EST-00004");
    expect(describeAudit(entry({ action: "user.create", after: { name: "Sara", username: "sara", role: "advisor" } })))
      .toBe("Added user Sara (Service Advisor)");
    expect(describeAudit(entry({ action: "user.update", before: { username: "sara", role: "advisor" }, after: { role: "owner" } })))
      .toBe("Changed user sara — Role: Service Advisor → Owner");
    expect(describeAudit(entry({ action: "backup.restore", after: { file: "Fleetfix G 2026-11-18 09-00.db" } }))).toBe("Restored a backup (Fleetfix G 2026-11-18 09-00.db)");
  });

  it("a purchase order changed after it was sent", () => {
    const po = { number: "PO-00004", supplier: "Gulf Parts", netFils: 9000, notes: null, lines: [{ description: "Brake pads", qty: 2, unitCostFils: 4500 }] };
    expect(describeAudit(entry({ action: "purchase_order.change", before: po, after: { ...po, supplier: "Deira Parts", netFils: 18000, lines: [{ ...po.lines[0], qty: 4 }] } })))
      .toBe("Changed PO-00004 after it was sent — supplier Gulf Parts → Deira Parts; 2 × Brake pads → 4 × Brake pads; total AED 90.00 → AED 180.00");
    expect(describeAudit(entry({ action: "purchase_order.change", before: po, after: { ...po, notes: "Urgent" } }))).toBe("Changed PO-00004 after it was sent — notes");
  });

  it("credit, receipts and credit notes", () => {
    expect(describeAudit(entry({ action: "credit.override", after: { document: "INV-00012", approvedBy: "Owner One" } })))
      .toBe("Approved going over the credit limit on INV-00012");
    expect(describeAudit(entry({ action: "discount.confirm", after: { document: "JC-00007", pct: 30, remark: "Fleet customer, agreed" } })))
      .toBe("Gave a 30% discount on JC-00007: Fleet customer, agreed");
    expect(describeAudit(entry({ action: "receipt.create", after: { receipt: "RCT-00004", customer: "Emirates Logistics", amountFils: 30000, allocations: [] } })))
      .toBe("Received RCT-00004 from Emirates Logistics: AED 300.00");
    expect(describeAudit(entry({ action: "receipt.create", after: { receipt: "RCT-00005", customer: "Emirates Logistics", amountFils: -1150, allocations: [] } })))
      .toBe("Refunded RCT-00005 to Emirates Logistics: AED 11.50");
    expect(describeAudit(entry({ action: "receipt.allocate", after: { receipt: "RCT-00004", allocations: [{ document: "INV-00007", amountFils: 2100 }] } })))
      .toBe("Allocated AED 21.00 of RCT-00004 to INV-00007");
    expect(describeAudit(entry({ action: "credit_note.issue", after: { creditNote: "CN-00001", invoice: "INV-00012", reason: "Wrong part", amountFils: 5250 } })))
      .toBe("Issued CN-00001 against INV-00012: Wrong part");
    expect(describeAudit(entry({ entityId: "credit", before: { overLimit: "warn" }, after: { overLimit: "block" } })))
      .toBe("Changed Customers & credit — Over the credit limit: Warn → Block");
  });
});

