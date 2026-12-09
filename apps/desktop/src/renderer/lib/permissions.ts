import { ACTIONS, type Action } from "@ffgp/shared";

/** Actions still allowed when a cloud garage is read-only (its subscription ended): looking, never changing. */
const READ_ONLY_ACTIONS: ReadonlySet<Action> = new Set<Action>([...ACTIONS.filter((a) => a.endsWith(".view")), "costs.view"]);

/** Whether the user may see the screen for this action (unchanged by read-only: "see and print everything"). */
export const visible = (perms: ReadonlySet<Action>, action: Action): boolean => perms.has(action);

/** Whether the user may do this action now; a read-only garage can't change anything. */
export const allowed = (perms: ReadonlySet<Action>, action: Action, readOnly: boolean): boolean =>
  visible(perms, action) && (!readOnly || READ_ONLY_ACTIONS.has(action));
