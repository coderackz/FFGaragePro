import { describe, expect, it } from "vitest";
import {
  ACTIONS, AREAS, AREA_ACTIONS, BUILT_IN_ROLES, OWNER_ROLE_ID, RIGHTS, actionsFor, docAction, normalizePermissions, roleInputSchema,
  type Action, type RolePermissions,
} from "../src/index";

const builtIn = (id: string) => BUILT_IN_ROLES.find((r) => r.id === id)!;

// The old fixed roles' sets, as rules.ts had them before documents.edit was retired.
const TODAY_ACCOUNTANT: string[] = [
  "customers.edit", "documents.edit", "invoices.issue", "payments.record", "costs.view", "reports.view", "inventory.edit", "purchases.manage",
  "credit_notes.issue", "messages.send", "books.view", "books.post", "payables.manage", "payroll.manage",
];
const TODAY_ADVISOR: string[] = ["customers.edit", "documents.edit", "invoices.issue", "messages.send"];
const swapDoc = (set: string[]): string[] => set.flatMap((a) => (a === "documents.edit" ? ["jobs.edit", "invoices.edit"] : [a]));
const sorted = (s: Iterable<string>) => [...s].sort();

describe("starter roles", () => {
  it("Move credit between customers: Admin / Accountant, Admin and the Owner, nobody else", () => {
    expect(builtIn("accountant").permissions.rights).toContain("credit.move");
    expect(builtIn("admin").permissions.rights).toContain("credit.move");
    expect(actionsFor(OWNER_ROLE_ID, null).has("credit.move")).toBe(true);
    for (const id of ["advisor", "cashier", "purchase_manager", "hr_manager"]) expect(actionsFor(id, builtIn(id).permissions).has("credit.move")).toBe(false);
    expect(RIGHTS.find((r) => r.key === "credit.move")).toEqual({ key: "credit.move", label: "Move credit between customers", needs: "invoices" });
  });
  it("Admin / Accountant is today's accountant plus the views (and Delete & void in Books, with Books like Zoho)", () => {
    const want = [...swapDoc(TODAY_ACCOUNTANT), "books.delete", "credit.move", "customers.view", "jobs.view", "invoices.view", "payments.view", "inventory.view", "purchases.view", "payables.view", "books.view", "payroll.view", "reports.view"];
    expect(sorted(actionsFor("accountant", builtIn("accountant").permissions))).toEqual(sorted(new Set(want)));
  });
  it("Service Advisor is today's advisor plus the views", () => {
    const want = [...swapDoc(TODAY_ADVISOR), "customers.view", "jobs.view", "invoices.view", "payments.view", "inventory.view"];
    expect(sorted(actionsFor("advisor", builtIn("advisor").permissions))).toEqual(sorted(new Set(want)));
  });
  it("has the six starters with fixed ids and discount sources", () => {
    expect(BUILT_IN_ROLES.map((r) => r.id)).toEqual(["accountant", "advisor", "cashier", "purchase_manager", "hr_manager", "admin"]);
    expect(BUILT_IN_ROLES.map((r) => r.discountFrom)).toEqual(["accountant", "advisor", null, null, null, "accountant"]);
  });
  it("Admin can set up the garage but cannot post to books or run payroll", () => {
    const a = actionsFor("admin", builtIn("admin").permissions);
    expect(a.has("settings.manage")).toBe(true);
    expect(a.has("books.view")).toBe(true);
    expect(a.has("books.post")).toBe(false);
    expect(a.has("payables.view")).toBe(true);
    expect(a.has("payables.manage")).toBe(false);
  });
  it("no starter role gets owner-only or retired actions, and all are already normalized", () => {
    for (const r of BUILT_IN_ROLES) {
      const a = actionsFor(r.id, r.permissions);
      for (const x of ["users.manage", "audit.view", "integrations.manage", "documents.edit"]) expect((a as ReadonlySet<string>).has(x)).toBe(false);
      expect(normalizePermissions(r.permissions)).toEqual(r.permissions);
    }
  });
});

describe("actionsFor", () => {
  it("gives the owner everything and a missing role nothing", () => {
    expect(OWNER_ROLE_ID).toBe("owner");
    expect(actionsFor("owner", null).size).toBe(ACTIONS.length);
    expect(actionsFor("x", null).size).toBe(0);
  });
  it("edit includes view, view does not include edit", () => {
    const a = actionsFor("r", { areas: { jobs: "edit", payments: "view" }, rights: [] });
    expect([...a].sort()).toEqual(["jobs.edit", "jobs.view", "payments.view"]);
  });
  it("never gives a non-owner an owner-only action, even smuggled into rights", () => {
    const smuggled = { areas: { settings: "edit" }, rights: ["users.manage", "audit.view", "integrations.manage", "documents.edit", "invoices.issue"] } as unknown as RolePermissions;
    const a = actionsFor("r", smuggled);
    for (const x of ["users.manage", "audit.view", "integrations.manage", "documents.edit"]) expect((a as ReadonlySet<string>).has(x)).toBe(false);
    expect(a.has("invoices.issue")).toBe(true);
    expect(a.has("settings.manage")).toBe(true);
  });
  it("a ticked right brings view of its area", () => {
    const a = actionsFor("r", { areas: {}, rights: ["costs.view"] });
    expect(a.has("costs.view")).toBe(true);
    expect(a.has("inventory.view")).toBe(true);
    expect(a.has("inventory.edit")).toBe(false);
  });
});

describe("normalizePermissions", () => {
  it("raises a right's area to view and never lowers", () => {
    expect(normalizePermissions({ areas: {}, rights: ["invoices.issue"] }).areas.invoices).toBe("view");
    expect(normalizePermissions({ areas: { invoices: "edit" }, rights: ["invoices.issue"] }).areas.invoices).toBe("edit");
  });
  it("drops unknown areas and rights", () => {
    const p = normalizePermissions({ areas: { jobs: "view", nope: "edit" }, rights: ["messages.send", "bogus"] } as unknown as RolePermissions);
    expect(p).toEqual({ areas: { jobs: "view", customers: "view" }, rights: ["messages.send"] });
  });
  it("treats areas or rights of the wrong shape as none, never substring-matching a string", () => {
    const shapes = [
      { areas: { jobs: "view" }, rights: 5 },
      { areas: { jobs: "view" }, rights: { 0: "invoices.issue" } },
      { areas: { jobs: "view" }, rights: "invoices.issue,messages.send" },
      { areas: { jobs: "view" }, rights: true },
    ];
    for (const p of shapes) {
      expect(normalizePermissions(p as unknown as RolePermissions)).toEqual({ areas: { jobs: "view" }, rights: [] });
      expect([...actionsFor("r", p as unknown as RolePermissions)]).toEqual(["jobs.view"]);
    }
    for (const areas of ["jobs", ["edit"], 7, null]) {
      expect(normalizePermissions({ areas, rights: ["messages.send"] } as unknown as RolePermissions)).toEqual({ areas: { customers: "view" }, rights: ["messages.send"] });
    }
    expect(normalizePermissions({} as RolePermissions)).toEqual({ areas: {}, rights: [] });
  });
  it("drops levels an area doesn't offer, including junk that names an object property", () => {
    const junk = { areas: { customers: "toString", jobs: "constructor", payments: "__proto__", reports: "edit", settings: "view", invoices: "view" }, rights: [] } as unknown as RolePermissions;
    expect(normalizePermissions(junk)).toEqual({ areas: { invoices: "view" }, rights: [] });
    const a = actionsFor("r", junk);
    expect([...a].sort()).toEqual(["invoices.view"]);
  });
});

describe("tables", () => {
  it("every right's area offers view, every area action is a real action", () => {
    for (const r of RIGHTS) expect(AREAS.find((a) => a.key === r.needs)!.levels).toContain("view");
    for (const v of Object.values(AREA_ACTIONS)) for (const x of [...v.view, ...v.edit]) expect(ACTIONS).toContain(x);
    expect(AREAS.map((a) => a.key)).toEqual(Object.keys(AREA_ACTIONS));
  });
  it("docAction maps document types to their area", () => {
    expect(docAction("estimate", "view")).toBe("jobs.view");
    expect(docAction("jobcard", "edit")).toBe("jobs.edit");
    expect(docAction("invoice", "edit")).toBe("invoices.edit");
    expect(docAction("credit_note", "view")).toBe("invoices.view");
  });
});

describe("roleInputSchema", () => {
  const ok = { name: "  Front desk ", permissions: { areas: { jobs: "view" }, rights: [] }, maxDiscountPct: 5 };
  it("trims the name and accepts good input", () => {
    expect(roleInputSchema.parse(ok).name).toBe("Front desk");
  });
  it("rejects blank or long names, bad discounts and levels an area lacks", () => {
    expect(roleInputSchema.safeParse({ ...ok, name: "  " }).success).toBe(false);
    expect(roleInputSchema.safeParse({ ...ok, name: "x".repeat(41) }).success).toBe(false);
    expect(roleInputSchema.safeParse({ ...ok, maxDiscountPct: 101 }).success).toBe(false);
    expect(roleInputSchema.safeParse({ ...ok, maxDiscountPct: -1 }).success).toBe(false);
    expect(roleInputSchema.safeParse({ ...ok, permissions: { areas: { settings: "view" }, rights: [] } }).success).toBe(false);
    expect(roleInputSchema.safeParse({ ...ok, permissions: { areas: { reports: "edit" }, rights: [] } }).success).toBe(false);
  });
});
