import { ACTIONS, actionsFor, BUILT_IN_ROLES, type Action } from "@ffgp/shared";
import { describe, expect, it } from "vitest";
import { allowed, visible } from "../src/renderer/lib/permissions";

/** A built-in role's permission set, as `/api/me` lists it. */
const role = (id: string) => actionsFor(id, BUILT_IN_ROLES.find((r) => r.id === id)?.permissions ?? null);
const owner = role("owner");
const advisor = role("advisor");
/** Actions that only look: still allowed when a cloud garage is read-only. */
const LOOKS: ReadonlySet<Action> = new Set<Action>(ACTIONS.filter((a) => a.endsWith(".view")));

describe("read-only permissions in the browser app (review #6)", () => {
  it("a read-only owner still sees Users and Settings but can't change them", () => {
    expect(visible(owner, "users.manage")).toBe(true);
    expect(visible(owner, "settings.manage")).toBe(true);
    expect(allowed(owner, "users.manage", true)).toBe(false);
    expect(allowed(owner, "reports.view", true)).toBe(true);
    expect(allowed(owner, "users.manage", false)).toBe(true);
  });
  it("roles still limit what is visible", () => {
    expect(visible(advisor, "users.manage")).toBe(false);
    expect(visible(advisor, "jobs.edit")).toBe(true);
  });
  it("a user whose role is missing (no permissions listed) may do nothing", () => {
    expect(visible(new Set(), "customers.view")).toBe(false);
    expect(allowed(new Set(), "customers.view", false)).toBe(false);
  });
});

describe("a read-only cloud garage blocks every write on screens (Review Focus 3)", () => {
  it("a role that may record payments can't while the garage is read-only", () => {
    const perms = new Set<Action>(["payments.view", "payments.record"]);
    expect(allowed(perms, "payments.record", false)).toBe(true);
    expect(allowed(perms, "payments.record", true)).toBe(false);
  });
  it("a custom role with every area at Edit and every right: no write is allowed, looking still is", () => {
    const everything = actionsFor("custom", {
      areas: { customers: "edit", jobs: "edit", invoices: "edit", payments: "edit", inventory: "edit", purchases: "edit", payables: "edit", books: "edit", payroll: "edit", reports: "view", settings: "edit" },
      rights: ["invoices.issue", "credit_notes.issue", "costs.view", "credit.override", "payroll.approve", "books.lock", "messages.send"],
    });
    for (const a of everything) {
      expect(allowed(everything, a, false), a).toBe(true);
      expect(allowed(everything, a, true), a).toBe(LOOKS.has(a) || a === "costs.view");
      expect(visible(everything, a), a).toBe(true);
    }
  });
});
