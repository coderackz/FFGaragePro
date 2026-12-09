import type { Action } from "@ffgp/shared";

/** The dashboard's figure tiles, in order. */
export type DashboardTile = "Estimates awaiting reply" | "Jobs in the workshop" | "Unpaid invoices" | "Outstanding";

/**
 * What the dashboard shows the signed-in user: only what their role opens, so it never asks the server for what it
 * would refuse (each part's rule is the server's for the call it makes, packages/server/src/access.ts).
 */
export function dashboardParts({ can, canSee }: { can(a: Action): boolean; canSee(a: Action): boolean }) {
  const jobs = canSee("jobs.view");
  const invoices = canSee("invoices.view");
  const tiles: DashboardTile[] = [
    ...(jobs ? (["Estimates awaiting reply", "Jobs in the workshop"] as const) : []),
    // Both come from the invoice list the dashboard already loads.
    ...(invoices ? (["Unpaid invoices", "Outstanding"] as const) : []),
  ];
  return {
    /** GET /api/documents?type=estimate|jobcard, and the "Workshop now" table. */
    jobs,
    /** GET /api/documents?type=invoice. */
    invoices,
    tiles,
    /** New estimate / New job card: creating one, now. */
    newDocuments: can("jobs.edit"),
    /** GET /api/parts?lowStock=1: the low stock notice opens Parts. */
    lowStock: canSee("inventory.view"),
    /** GET /api/parts-requests. */
    partsRequests: canSee("purchases.view"),
    /** GET /api/payroll/expiring. */
    expiringDocuments: canSee("payroll.view"),
    /** Failed messages: there to be tried again (its Try again needs messages.send now). */
    failedMessages: canSee("messages.send"),
    /** GET /api/messages/statements-due: there to be sent. */
    statementsDue: canSee("payments.view") && canSee("messages.send"),
  };
}
