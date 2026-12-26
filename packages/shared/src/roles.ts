import { z } from "zod";
import { ACTIONS, type Action, type DocType } from "./rules";

export type Access = "none" | "view" | "edit";

export const AREA_KEYS = ["customers", "jobs", "invoices", "payments", "inventory", "purchases", "payables", "books", "payroll", "reports", "settings"] as const;
export type AreaKey = (typeof AREA_KEYS)[number];

const FULL: readonly Access[] = ["none", "view", "edit"];

export const AREAS: readonly { key: AreaKey; label: string; covers: string; levels: readonly Access[] }[] = [
  { key: "customers", label: "Customers & vehicles", covers: "Customers, vehicles and contacts", levels: FULL },
  { key: "jobs", label: "Estimates & job cards", covers: "Estimates, job cards, signing links, job steps and parts requests from a job", levels: FULL },
  { key: "invoices", label: "Invoices & credit notes", covers: "Invoices (drafts) and the credit notes list", levels: FULL },
  { key: "payments", label: "Customer payments", covers: "Receipts, receiving payments, statements and ageing", levels: FULL },
  { key: "inventory", label: "Parts & stock", covers: "Parts, stock counts and adjustments, stock reports", levels: FULL },
  { key: "purchases", label: "Purchases & suppliers", covers: "Purchase orders, reorder, suppliers, returns and claims", levels: FULL },
  { key: "payables", label: "Bills, expenses & bank", covers: "Bills, expenses, bank and cash, supplier payments, what we owe", levels: FULL },
  { key: "books", label: "Books & VAT", covers: "Books, journals, the VAT return and fixed assets", levels: FULL },
  { key: "payroll", label: "HR & payroll", covers: "Employees, payroll and settlements", levels: FULL },
  { key: "reports", label: "Reports", covers: "The Reports menu and the money figures on the dashboard", levels: ["none", "view"] },
  { key: "settings", label: "Settings", covers: "Settings screens, promo codes, message templates, numbering and sync issues (not Users & roles)", levels: ["none", "edit"] },
];

export const AREA_ACTIONS: Record<AreaKey, { view: Action[]; edit: Action[] }> = {
  customers: { view: ["customers.view"], edit: ["customers.edit"] },
  jobs: { view: ["jobs.view"], edit: ["jobs.edit"] },
  invoices: { view: ["invoices.view"], edit: ["invoices.edit"] },
  payments: { view: ["payments.view"], edit: ["payments.record"] },
  inventory: { view: ["inventory.view"], edit: ["inventory.edit"] },
  purchases: { view: ["purchases.view"], edit: ["purchases.manage"] },
  payables: { view: ["payables.view"], edit: ["payables.manage"] },
  books: { view: ["books.view"], edit: ["books.post"] },
  payroll: { view: ["payroll.view"], edit: ["payroll.manage"] },
  reports: { view: ["reports.view"], edit: [] },
  settings: { view: [], edit: ["settings.manage"] },
};

export type Right = "invoices.issue" | "credit_notes.issue" | "costs.view" | "credit.override" | "payroll.approve" | "books.lock" | "books.delete" | "messages.send" | "credit.move";

export const RIGHTS: readonly { key: Right; label: string; needs: AreaKey }[] = [
  { key: "invoices.issue", label: "Issue invoices", needs: "invoices" },
  { key: "credit_notes.issue", label: "Issue credit notes", needs: "invoices" },
  { key: "costs.view", label: "See costs & margins", needs: "inventory" },
  { key: "credit.override", label: "Approve over credit limit or an expired promo", needs: "invoices" },
  { key: "payroll.approve", label: "Approve payroll", needs: "payroll" },
  { key: "books.lock", label: "Lock books & file VAT", needs: "books" },
  { key: "books.delete", label: "Delete & void in Books", needs: "payables" },
  { key: "messages.send", label: "Send messages (WhatsApp, email)", needs: "customers" },
  { key: "credit.move", label: "Move credit between customers", needs: "invoices" },
];

export interface RolePermissions {
  areas: Partial<Record<AreaKey, Access>>;
  rights: Right[];
}

const areaLevels = (k: AreaKey) => AREAS.find((a) => a.key === k)!.levels;

export const rolePermissionsSchema = z.object({
  areas: z
    .object(Object.fromEntries(AREA_KEYS.map((k) => [k, z.enum(["none", "view", "edit"]).optional()])) as Record<AreaKey, z.ZodOptional<z.ZodEnum<{ none: "none"; view: "view"; edit: "edit" }>>>)
    .refine((a) => AREA_KEYS.every((k) => a[k] === undefined || areaLevels(k).includes(a[k]!)), "That area does not offer this level"),
  rights: z.array(z.enum(RIGHTS.map((r) => r.key) as [Right, ...Right[]])).max(RIGHTS.length),
});

export const roleInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  permissions: rolePermissionsSchema,
  maxDiscountPct: z.number().min(0).max(100),
});
export type RoleInput = z.infer<typeof roleInputSchema>;

const RANK: Record<Access, number> = { none: 0, view: 1, edit: 2 };

/** Each ticked right lifts its area to at least View (Edit where the area has no View); unknown keys and levels an area
 * doesn't offer are dropped. */
export function normalizePermissions(p: RolePermissions): RolePermissions {
  const areas: Partial<Record<AreaKey, Access>> = {};
  // Stored permissions may come from another PC or a hand-edited row: anything of the wrong shape counts as nothing.
  const given: Record<string, unknown> = typeof p.areas === "object" && p.areas !== null && !Array.isArray(p.areas) ? p.areas : {};
  const ticked: unknown[] = Array.isArray(p.rights) ? p.rights : [];
  for (const k of AREA_KEYS) {
    const level = Object.hasOwn(given, k) ? given[k] : undefined;
    if (typeof level === "string" && (areaLevels(k) as readonly string[]).includes(level)) areas[k] = level as Access;
  }
  const rights: Right[] = [];
  for (const r of RIGHTS) {
    if (!ticked.includes(r.key)) continue;
    rights.push(r.key);
    const want: Access = areaLevels(r.needs).includes("view") ? "view" : "edit";
    if (RANK[areas[r.needs] ?? "none"] < RANK[want]) areas[r.needs] = want;
  }
  return { areas, rights };
}

export const OWNER_ROLE_ID = "owner";

/** What no role but the Owner may ever hold. */
const OWNER_ONLY: ReadonlySet<Action> = new Set<Action>(["users.manage", "audit.view", "integrations.manage"]);

/** The actions a role grants. The Owner gets all; a role that can't be found gets none. */
export function actionsFor(roleId: string | null, p: RolePermissions | null): ReadonlySet<Action> {
  if (roleId === OWNER_ROLE_ID) return new Set(ACTIONS);
  const out = new Set<Action>();
  if (!p) return out;
  const n = normalizePermissions(p);
  for (const k of AREA_KEYS) {
    const level = n.areas[k] ?? "none";
    if (level !== "none") for (const a of AREA_ACTIONS[k].view) out.add(a);
    if (level === "edit") for (const a of AREA_ACTIONS[k].edit) out.add(a);
  }
  for (const r of n.rights) out.add(r);
  for (const a of OWNER_ONLY) out.delete(a);
  return out;
}

type Starter = { id: string; name: string; permissions: RolePermissions; discountFrom: "accountant" | "advisor" | null };

export const BUILT_IN_ROLES: readonly Starter[] = [
  {
    id: "accountant", name: "Admin / Accountant", discountFrom: "accountant",
    permissions: {
      areas: { customers: "edit", jobs: "edit", invoices: "edit", payments: "edit", inventory: "edit", purchases: "edit", payables: "edit", books: "edit", payroll: "edit", reports: "view" },
      rights: ["invoices.issue", "credit_notes.issue", "costs.view", "books.delete", "messages.send", "credit.move"],
    },
  },
  {
    id: "advisor", name: "Service Advisor", discountFrom: "advisor",
    permissions: { areas: { customers: "edit", jobs: "edit", invoices: "edit", payments: "view", inventory: "view" }, rights: ["invoices.issue", "messages.send"] },
  },
  {
    id: "cashier", name: "Cashier", discountFrom: null,
    permissions: { areas: { customers: "view", jobs: "view", invoices: "view", payments: "edit" }, rights: ["invoices.issue"] },
  },
  {
    id: "purchase_manager", name: "Purchase Manager", discountFrom: null,
    permissions: { areas: { jobs: "view", inventory: "edit", purchases: "edit", payables: "view", reports: "view" }, rights: ["costs.view"] },
  },
  { id: "hr_manager", name: "HR Manager", discountFrom: null, permissions: { areas: { payroll: "edit" }, rights: [] } },
  {
    id: "admin", name: "Admin", discountFrom: "accountant",
    permissions: {
      areas: { customers: "edit", jobs: "edit", invoices: "edit", payments: "edit", inventory: "edit", purchases: "edit", payables: "view", books: "view", reports: "view", settings: "edit" },
      rights: ["invoices.issue", "credit_notes.issue", "costs.view", "books.delete", "messages.send", "credit.move"],
    },
  },
];

/** The action that guards a document of this type: estimates and job cards are one area, invoices and credit notes another. */
export function docAction(type: DocType, level: "view" | "edit"): Action {
  return `${type === "estimate" || type === "jobcard" ? "jobs" : "invoices"}.${level}`;
}
