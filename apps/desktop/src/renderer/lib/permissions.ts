import type { Action } from "@ffgp/shared";

/** Actions still allowed when a cloud garage is read-only (its subscription ended). */
const READ_ONLY_ACTIONS: ReadonlySet<Action> = new Set<Action>(["reports.view", "costs.view"]);

/** The signed-in user's permissions, as `/api/me` lists them. */
type Holder = { permissions?: readonly Action[] };

/** Whether the user may see the screen for this action (unchanged by read-only: "see and print everything"). */
export const visible = (user: Holder, action: Action): boolean => !!user.permissions?.includes(action);

/** Whether the user may do this action now; a read-only garage can't change anything. */
export const allowed = (user: Holder, action: Action, readOnly: boolean): boolean =>
  visible(user, action) && (!readOnly || READ_ONLY_ACTIONS.has(action));
