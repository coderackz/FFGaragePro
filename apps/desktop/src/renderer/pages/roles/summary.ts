import { AREAS, normalizePermissions } from "@ffgp/shared";
import type { RoleRow } from "../../lib/types";

const LEVEL = { none: "No access", view: "View", edit: "Edit" } as const;

/** "Customers & vehicles: Edit · Invoices & credit notes: View": the areas a role reaches, for the help line under a role picker. */
export function roleSummary(role: RoleRow | undefined): string {
  if (!role) return "";
  if (role.owner) return "Everything";
  const { areas } = normalizePermissions(role.permissions);
  const parts = AREAS.filter((a) => (areas[a.key] ?? "none") !== "none").map((a) => `${a.label}: ${LEVEL[areas[a.key]!]}`);
  return parts.length ? parts.join(" · ") : "No access to anything yet";
}

export { LEVEL as LEVEL_LABEL };
