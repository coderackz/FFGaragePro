import type { Action } from "@ffgp/shared";
import {
  Banknote, BookOpen, HandCoins, ClipboardList, Car, ChartBar, FileMinus, FileText, Hammer, IdCard, Landmark, LayoutDashboard, LifeBuoy, Package, Plug, Receipt, Scale, Settings, ShoppingCart, TicketPercent, Truck, Undo2, Users, Wallet, Wrench, type LucideIcon,
} from "lucide-react";

/**
 * What each screen needs the user's role to allow, by route path. The side menu and the routes in App.tsx both read
 * it, so a menu item and its screen can't disagree; each matches the server's rule for the calls the screen makes
 * (packages/server/src/access.ts). Documents (by their type) and Settings sections (by their tile) are checked where
 * they open.
 */
export const SCREENS = {
  "/estimates": "jobs.view",
  "/jobcards": "jobs.view",
  "/invoices": "invoices.view",
  "/credit-notes": "invoices.view",
  "/customers": "customers.view",
  "/customers/:id": "customers.view",
  "/vehicles": "customers.view",
  "/receipts": "payments.view",
  "/bills": "payables.view",
  "/bills/new": "payables.manage",
  "/bills/:id/edit": "payables.manage",
  "/expenses": "payables.view",
  "/expenses/new": "payables.manage",
  "/expenses/:id/edit": "payables.manage",
  "/payments-made": "payables.view",
  "/bank": "payables.view",
  "/bank/:id/reconcile": "payables.view",
  // A supplier's account: what we owe them and what we paid.
  "/suppliers/:id": "payables.view",
  "/reports/payables-aging": "payables.view",
  "/books": "books.view",
  "/books/trial-balance": "books.view",
  "/books/profit-loss": "books.view",
  "/books/balance-sheet": "books.view",
  "/books/ledger": "books.view",
  "/books/journals": "books.view",
  "/books/journals/:id": "books.view",
  // Writing journals (the editor also picks customers, which the books' View doesn't open).
  "/books/journals/new": "books.post",
  "/books/drafts/:id": "books.post",
  "/books/manual/:id/edit": "books.post",
  "/books/opening": "books.post",
  "/books/accounts": "books.view",
  "/books/health": "books.view",
  "/books/vat": "books.view",
  "/books/assets": "books.view",
  "/books/assets/:id": "books.view",
  "/employees": "payroll.view",
  "/employees/:id": "payroll.view",
  "/employees/:id/settlement": "payroll.view",
  "/payroll": "payroll.view",
  "/payroll/:id": "payroll.view",
  "/parts": "inventory.view",
  "/parts/:id": "inventory.view",
  "/purchase-orders": "purchases.view",
  "/purchase-orders/new": "purchases.manage",
  "/purchase-orders/:id": "purchases.view",
  "/reorder": "purchases.view",
  // Supplier returns, cores and warranty claims belong to Purchases & suppliers.
  "/returns": "purchases.view",
  "/suppliers": "purchases.view",
  "/reports/aging": "reports.view",
  "/reports/promo-codes": "reports.view",
  "/reports/stock": "costs.view",
  "/settings": "settings.manage",
  "/settings/integrations": "integrations.manage",
  "/users": "users.manage",
} as const satisfies Record<string, Action>;
export type ScreenPath = keyof typeof SCREENS;

/** Screens that only change things (editors): they open only when the user may do it now, so not in a read-only garage. */
const EDITORS: ReadonlySet<ScreenPath> = new Set<ScreenPath>([
  "/books/journals/new", "/books/drafts/:id", "/books/manual/:id/edit", "/books/opening", "/purchase-orders/new", "/bills/new", "/bills/:id/edit", "/expenses/new", "/expenses/:id/edit",
]);

/** Whether the user may open this screen: see it, or for an editor, do what it does now. */
export function opens(path: ScreenPath, auth: { can(a: Action): boolean; canSee(a: Action): boolean }): boolean {
  return EDITORS.has(path) ? auth.can(SCREENS[path]) : auth.canSee(SCREENS[path]);
}

export interface NavItem { to: string; label: string; icon: LucideIcon; end?: boolean }
export interface NavGroup { section: string | null; items: NavItem[] }

const item = (to: ScreenPath, label: string, icon: LucideIcon) => ({ to, label, icon });

/**
 * The side menu, under standard headings: each item shows when the user's role opens its screen, and a heading with
 * nothing the user may open is left out. A user whose role was removed sees the Dashboard only.
 */
export function navGroups(can: (a: Action) => boolean, roleless = false): NavGroup[] {
  const dashboard: NavGroup = { section: null, items: [{ to: "/", label: "Dashboard", icon: LayoutDashboard, end: true }] };
  if (roleless) return [dashboard];
  const groups: { section: string; items: NavItem[] }[] = [
    {
      section: "Operations",
      items: [
        item("/estimates", "Estimates", FileText),
        item("/jobcards", "Job Cards", Wrench),
        item("/invoices", "Invoices", Receipt),
        item("/customers", "Customers", Users),
        item("/vehicles", "Vehicles", Car),
      ],
    },
    {
      section: "Finance",
      items: [
        item("/receipts", "Receipts", Banknote),
        item("/credit-notes", "Credit Notes", FileMinus),
        item("/bills", "Bills", FileText),
        item("/payments-made", "Payments made", HandCoins),
        item("/expenses", "Expenses", Wallet),
        item("/bank", "Bank & cash", Landmark),
      ],
    },
    {
      section: "Accounts",
      items: [item("/books", "Books", BookOpen), item("/books/vat", "VAT return", Scale), item("/books/assets", "Fixed assets", Hammer)],
    },
    { section: "HR & Payroll", items: [item("/employees", "Employees", IdCard), item("/payroll", "Payroll", Banknote)] },
    {
      section: "Inventory",
      items: [
        item("/parts", "Parts", Package),
        // Vendors are for those who buy: advisors request parts from the job card and never see who supplies them.
        item("/purchase-orders", "Purchases", ShoppingCart),
        item("/reorder", "Reorder", ClipboardList),
        item("/returns", "Returns & claims", Undo2),
        item("/suppliers", "Suppliers", Truck),
      ],
    },
    {
      section: "Reports",
      items: [
        item("/reports/aging", "Aging", ChartBar),
        item("/reports/payables-aging", "Payables aging", ChartBar),
        item("/reports/promo-codes", "Promo codes", TicketPercent),
        item("/reports/stock", "Stock reports", ChartBar),
      ],
    },
    { section: "Knowledge", items: [{ to: "/knowledge", label: "Help & guides", icon: LifeBuoy }] },
    // Users & roles live inside Settings.
    { section: "Settings", items: [item("/settings", "Settings", Settings), item("/settings/integrations", "Integrations", Plug)] },
  ];
  const opens = (to: string) => !(to in SCREENS) || can(SCREENS[to as ScreenPath]);
  return [dashboard, ...groups.map((g) => ({ section: g.section, items: g.items.filter((i) => opens(i.to)) })).filter((g) => g.items.length)];
}
