import { Sheet } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { exportXlsx, type ExportColumn } from "../books/export";
import { get } from "../lib/api";
import { formatAED } from "../lib/format";
import { listSheet, MAX_ROWS, type ListTotal } from "../lib/listSheet";
import { Button, Input } from "./ui";

export interface Range { from: string; to: string }
export const ANY_DATE: Range = { from: "", to: "" };

export function DateRange({ range, onRange }: { range: Range; onRange: (r: Range) => void }) {
  return (
    <div className="flex items-center gap-2">
      <Input type="date" value={range.from} max={range.to || undefined} onChange={(e) => onRange({ ...range, from: e.target.value })} aria-label="From" className="!w-36" />
      <span className="text-sm text-zinc-500">to</span>
      <Input type="date" value={range.to} min={range.from || undefined} onChange={(e) => onRange({ ...range, to: e.target.value })} aria-label="To" className="!w-36" />
    </div>
  );
}

/**
 * What a filtered list comes to (everything that matches, not only the rows shown) and its Excel download. `url` is
 * the list's own address without a limit; `rowsOf` picks its rows out of the answer, already as the columns' values.
 */
export function ListSummary<R>({ total, noun, note, balanceLabel, file, url, range, columns, rowsOf, amountKey, balanceKey }: {
  total: ListTotal | undefined; noun: string; note?: ReactNode; balanceLabel?: string;
  file: string; url: string; range: Range; columns: ExportColumn[]; rowsOf: (res: R) => Record<string, unknown>[]; amountKey?: string; balanceKey?: string;
}) {
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const res = await get<R & { more?: boolean; total?: ListTotal }>(`${url}&limit=${MAX_ROWS}`);
      const sheet = listSheet({ title: file, range, columns, rows: rowsOf(res), total: res.total, amountKey, balanceKey });
      await exportXlsx(sheet.subtitle ? `${file} ${sheet.subtitle}` : file, sheet);
      if (res.more) toast.warning(`Only the first ${MAX_ROWS.toLocaleString("en-US")} rows are in the file. Choose dates for the rest.`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-zinc-600" data-testid="list-total">
        {total && (
          <>
            <span>{total.count.toLocaleString("en-US")} {noun}{total.count === 1 ? "" : "s"}</span>
            {total.amountFils !== undefined && <span>Total <b className="font-semibold text-zinc-900 tabular">{formatAED(total.amountFils)}</b></span>}
            {balanceLabel && total.balanceFils !== undefined && <span>{balanceLabel} <b className="font-semibold text-zinc-900 tabular">{formatAED(total.balanceFils)}</b></span>}
            {note && <span className="text-zinc-500">{note}</span>}
          </>
        )}
      </div>
      <Button size="sm" icon={<Sheet className="size-3.5" />} busy={busy} onClick={() => void download()}>Excel</Button>
    </div>
  );
}
