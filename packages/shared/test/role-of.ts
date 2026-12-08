import { actionsFor, BUILT_IN_ROLES, OWNER_ROLE_ID, type Action } from "../src/index";

/** A signed-in subject holding a starter role (or the Owner), as the server builds it. */
export const roleOf = (id: string): { perms: ReadonlySet<Action> } => ({
  perms: actionsFor(id, id === OWNER_ROLE_ID ? null : BUILT_IN_ROLES.find((r) => r.id === id)?.permissions ?? null),
});
