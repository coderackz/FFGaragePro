import { formatAED, formatDateTime } from "../lib/format";
import { useApi } from "../lib/useApi";
import type { OwnerType } from "./Attachments";
import { Empty, Spinner } from "./ui";

interface Entry { id: string; action: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; user: string | null; createdAt: string }

const ACTIONS: Record<string, string> = { "item.create": "Created", "item.edit": "Edited", "item.void": "Voided", "item.delete": "Deleted" };
const FIELDS: Record<string, string> = {
  status: "status", supplierId: "supplier", supplierInvoiceNo: "bill number", billDate: "date", date: "date", dueDate: "due date", notes: "notes", grossFils: "amount",
  amountFils: "amount", lines: "lines", narration: "narration", paidFromAccountId: "paid from", payee: "payee", reference: "reference", method: "method",
  chequeNo: "cheque number", chequeDate: "cheque date", paidAt: "date", allocations: "bills paid", number: "number",
};

/** What an edit changed, in words: "amount AED 105.00 → AED 126.00, lines". */
function changes(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string {
  if (!before || !after) return "";
  return Object.keys(after)
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null))
    .map((k) => {
      const label = FIELDS[k] ?? k;
      const b = before[k];
      const a = after[k];
      if (k.endsWith("Fils") && typeof a === "number") return `${label} ${typeof b === "number" ? formatAED(b) : "—"} → ${formatAED(a)}`;
      if (typeof a === "string" && (typeof b === "string" || b == null) && a.length < 40) return `${label} ${b || "—"} → ${a}`;
      return label;
    })
    .join(", ");
}

/** Who created, edited, voided or deleted an item, and when (newest first). */
export function ItemHistory({ entity, id }: { entity: OwnerType; id: string }) {
  const { data } = useApi<{ entries: Entry[] }>(`/api/history/${entity}/${id}`);
  if (!data) return <Spinner />;
  if (!data.entries.length) return <Empty title="No history yet" />;
  return (
    <ol className="space-y-3 text-sm" data-testid="item-history">
      {data.entries.map((e) => (
        <li key={e.id} className="border-l-2 border-zinc-200 pl-3">
          <div className="font-medium">{ACTIONS[e.action] ?? e.action}</div>
          <div className="text-xs text-zinc-500">{e.user ?? "Someone"} · {formatDateTime(e.createdAt)}</div>
          {e.action === "item.edit" && <div className="mt-0.5 text-zinc-700">{changes(e.before, e.after) || "No change"}</div>}
          {e.action === "item.void" && typeof e.after?.reason === "string" && <div className="mt-0.5 text-zinc-700">{e.after.reason}</div>}
        </li>
      ))}
    </ol>
  );
}
