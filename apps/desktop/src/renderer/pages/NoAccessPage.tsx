import { Empty } from "../components/ui";

export const NO_ACCESS = "You don't have access to this — ask the Owner";
export const ROLE_REMOVED = "Your role was removed — ask the Owner";

/** A screen the user's role doesn't open (reached by a link or a typed address), or every screen when the role is gone. */
export function NoAccessPage({ roleless = false }: { roleless?: boolean }) {
  return (
    <div data-testid="no-access">
      <Empty title={roleless ? ROLE_REMOVED : NO_ACCESS} />
    </div>
  );
}
