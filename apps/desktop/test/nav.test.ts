import { actionsFor, BUILT_IN_ROLES, type Action, type RolePermissions } from "@ffgp/shared";
import { describe, expect, it } from "vitest";
import { navGroups, opens, SCREENS } from "../src/renderer/components/nav";
import { allowed, visible } from "../src/renderer/lib/permissions";
import { GUIDES, searchGuides } from "../src/renderer/help/guides";
import { TILES } from "../src/renderer/pages/settings/tiles";

const builtIn = (role: string) => {
  const perms = actionsFor(role, BUILT_IN_ROLES.find((r) => r.id === role)?.permissions ?? null);
  return (a: Action) => perms.has(a);
};
const custom = (p: RolePermissions) => {
  const perms = actionsFor("custom", p);
  return (a: Action) => perms.has(a);
};
/** The menu as headings and the items under each. */
const menu = (groups: ReturnType<typeof navGroups>) => groups.map((g) => [g.section, g.items.map((i) => i.label)]);
const labels = (groups: ReturnType<typeof navGroups>) => groups.flatMap((g) => g.items.map((i) => i.label));

/** The side menus accountants and advisors had before roles (main at 66cee3e): the built-in roles must keep them (plus Payments made, added with Books like Zoho). */
const ACCOUNTANT_TODAY = [
  [null, ["Dashboard"]],
  ["Operations", ["Estimates", "Job Cards", "Invoices", "Customers", "Vehicles"]],
  ["Finance", ["Receipts", "Credit Notes", "Bills", "Payments made", "Expenses", "Bank & cash"]],
  ["Accounts", ["Books", "VAT return", "Fixed assets"]],
  ["HR & Payroll", ["Employees", "Payroll"]],
  ["Inventory", ["Parts", "Purchases", "Reorder", "Returns & claims", "Suppliers"]],
  ["Reports", ["Aging", "Payables aging", "Promo codes", "Stock reports"]],
  ["Knowledge", ["Help & guides"]],
];
const ADVISOR_TODAY = [
  [null, ["Dashboard"]],
  ["Operations", ["Estimates", "Job Cards", "Invoices", "Customers", "Vehicles"]],
  ["Finance", ["Receipts", "Credit Notes"]],
  ["Inventory", ["Parts"]],
  ["Knowledge", ["Help & guides"]],
];

describe("the side menu", () => {
  it("owner sees every group in order", () => {
    const groups = navGroups(builtIn("owner"));
    expect(groups.map((g) => g.section)).toEqual([null, "Operations", "Finance", "Accounts", "HR & Payroll", "Inventory", "Reports", "Knowledge", "Settings"]);
    expect(groups.find((g) => g.section === "Operations")!.items.map((i) => i.label)).toEqual(["Estimates", "Job Cards", "Invoices", "Customers", "Vehicles"]);
    expect(groups.find((g) => g.section === "Settings")!.items.map((i) => i.label)).toEqual(["Settings", "Integrations"]);
  });
  it("the built-in Admin / Accountant and Service Advisor keep today's menus exactly", () => {
    expect(menu(navGroups(builtIn("accountant")))).toEqual(ACCOUNTANT_TODAY);
    expect(menu(navGroups(builtIn("advisor")))).toEqual(ADVISOR_TODAY);
  });
  it("a Cashier sees the counter's screens only", () => {
    expect(labels(navGroups(builtIn("cashier")))).toEqual(["Dashboard", "Estimates", "Job Cards", "Invoices", "Customers", "Vehicles", "Receipts", "Credit Notes", "Help & guides"]);
  });
  it("Returns & claims go with Purchases; Payables aging with Bills", () => {
    expect(labels(navGroups(custom({ areas: { purchases: "view" }, rights: [] }))))
      .toEqual(["Dashboard", "Purchases", "Reorder", "Returns & claims", "Suppliers", "Help & guides"]);
    expect(labels(navGroups(custom({ areas: { payables: "view" }, rights: [] }))))
      .toEqual(["Dashboard", "Bills", "Payments made", "Expenses", "Bank & cash", "Payables aging", "Help & guides"]);
  });
  it("Admin gets Settings but not Integrations (Owner only)", () => {
    const groups = navGroups(builtIn("admin"));
    expect(groups.find((g) => g.section === "Settings")!.items.map((i) => i.label)).toEqual(["Settings"]);
  });
  it("a user whose role was removed sees the Dashboard only", () => {
    expect(menu(navGroups(() => false, true))).toEqual([[null, ["Dashboard"]]]);
  });
  it("each menu item opens a screen gated by the same action (App.tsx reads SCREENS too)", () => {
    for (const item of navGroups(builtIn("owner")).flatMap((g) => g.items)) {
      if (item.to === "/" || item.to === "/knowledge") continue;
      expect(SCREENS, item.to).toHaveProperty([item.to]);
    }
    expect(SCREENS["/returns"]).toBe("purchases.view");
    // Settings → Integrations opens the Integrations tile: same gate.
    expect(TILES.find((t) => t.id === "integrations")!.action).toBe(SCREENS["/settings/integrations"]);
  });
});

describe("settings tiles follow the role", () => {
  it("Users & roles, the activity log and integrations are the Owner's", () => {
    const action = (id: string) => TILES.find((t) => t.id === id)!.action ?? "settings.manage";
    expect(action("users")).toBe("users.manage");
    expect(action("activity")).toBe("audit.view");
    expect(action("integrations")).toBe("integrations.manage");
    expect(action("garage")).toBe("settings.manage");
    const admin = builtIn("admin");
    expect(TILES.filter((t) => !admin(t.action ?? "settings.manage")).map((t) => t.id)).toEqual(["users", "activity", "cloud", "other-pcs", "integrations"]);
  });
});

describe("Knowledge", () => {
  it("guides search", () => {
    expect(GUIDES).toHaveLength(14);
    expect(searchGuides("gratuity").map((g) => g.slug)).toContain("payroll");
    expect(searchGuides("")).toHaveLength(14);
  });
});

describe("editors open only when the user may write now", () => {
  it("a read-only garage opens Journals but not the journal editor or opening balances", () => {
    const perms = actionsFor("owner", null);
    const auth = (readOnly: boolean) => ({ can: (a: Action) => allowed(perms, a, readOnly), canSee: (a: Action) => visible(perms, a) });
    expect(opens("/books/journals", auth(true))).toBe(true);
    for (const editor of ["/books/journals/new", "/books/drafts/:id", "/books/opening", "/purchase-orders/new"] as const) {
      expect(opens(editor, auth(true)), editor).toBe(false);
      expect(opens(editor, auth(false)), editor).toBe(true);
    }
  });
});
