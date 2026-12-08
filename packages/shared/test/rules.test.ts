import { describe, expect, it } from "vitest";
import { roleOf } from "./role-of";
import { can, formatDocNumber, formatPoNumber } from "../src/index";

describe("document numbers", () => {
  it("pads per type", () => {
    expect(formatDocNumber("invoice", 7)).toBe("INV-00007");
    expect(formatDocNumber("estimate", 12345)).toBe("EST-12345");
    expect(formatDocNumber("jobcard", 123456)).toBe("JC-123456");
  });
  it("adds a device series when there is one", () => {
    expect(formatDocNumber("invoice", 3, "P1")).toBe("INV-P1-00003");
    expect(formatDocNumber("invoice", 3, "")).toBe("INV-00003");
    expect(formatPoNumber(4, "P2")).toBe("PO-P2-00004");
  });
  it("uses the garage's own prefix when given", () => {
    expect(formatDocNumber("invoice", 12, "", "TI")).toBe("TI-00012");
    expect(formatPoNumber(5, "", "LPO")).toBe("LPO-00005");
  });
});

describe("activity log permission", () => {
  it("only the owner sees the activity log", () => {
    expect(can(roleOf("owner"), "audit.view")).toBe(true);
    expect(can(roleOf("accountant"), "audit.view")).toBe(false);
    expect(can(roleOf("advisor"), "audit.view")).toBe(false);
  });
});

describe("permissions", () => {
  it("restricts by role", () => {
    expect(can(roleOf("advisor"), "users.manage")).toBe(false);
    expect(can(roleOf("owner"), "users.manage")).toBe(true);
    expect(can(roleOf("accountant"), "payments.record")).toBe(true);
    expect(can(roleOf("advisor"), "payments.record")).toBe(false);
    expect(can(roleOf("advisor"), "jobs.edit")).toBe(true);
    expect(can(roleOf("advisor"), "invoices.edit")).toBe(true);
    expect(can(roleOf("advisor"), "costs.view")).toBe(false);
  });
  it("nobody signed in, or a role that can't be found, may do nothing", () => {
    expect(can(null, "customers.view")).toBe(false);
    expect(can(roleOf("gone"), "customers.view")).toBe(false);
  });
});
