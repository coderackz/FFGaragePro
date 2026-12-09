import { actionsFor, BUILT_IN_ROLES, type Action } from "@ffgp/shared";
import { describe, expect, it } from "vitest";
import { allowed, visible } from "../src/renderer/lib/permissions";
import { dashboardParts } from "../src/renderer/pages/dashboardParts";

/** A built-in role's dashboard, as the screen asks for it (read-only: the cloud garage's subscription ended). */
const as = (role: string, readOnly = false) => {
  const perms = actionsFor(role, BUILT_IN_ROLES.find((r) => r.id === role)?.permissions ?? null);
  return dashboardParts({ can: (a: Action) => allowed(perms, a, readOnly), canSee: (a: Action) => visible(perms, a) });
};
const ALL_TILES = ["Estimates awaiting reply", "Jobs in the workshop", "Unpaid invoices", "Outstanding"];

describe("the dashboard follows the role", () => {
  it("the Service Advisor keeps today's dashboard, Outstanding included", () => {
    const d = as("advisor");
    expect(d.tiles).toEqual(ALL_TILES);
    expect(d).toMatchObject({ jobs: true, invoices: true, newDocuments: true, lowStock: true, failedMessages: true, statementsDue: true, partsRequests: false, expiringDocuments: false });
  });
  it("the Admin / Accountant and the Owner see every tile", () => {
    expect(as("accountant").tiles).toEqual(ALL_TILES);
    expect(as("owner").tiles).toEqual(ALL_TILES);
    expect(as("accountant")).toMatchObject({ partsRequests: true, expiringDocuments: true });
  });
  it("a Cashier sees the tiles, but nothing they can't open or do", () => {
    const d = as("cashier");
    expect(d.tiles).toEqual(ALL_TILES);
    expect(d).toMatchObject({ newDocuments: false, lowStock: false, partsRequests: false, expiringDocuments: false, failedMessages: false, statementsDue: false });
  });
  it("an HR Manager: no document tiles at all, staff documents expiring", () => {
    const d = as("hr_manager");
    expect(d.tiles).toEqual([]);
    expect(d).toMatchObject({ jobs: false, invoices: false, expiringDocuments: true, lowStock: false });
  });
  it("a read-only garage still shows the figures, but no New estimate / New job card", () => {
    const d = as("owner", true);
    expect(d.tiles).toEqual(ALL_TILES);
    expect(d.newDocuments).toBe(false);
  });
});
