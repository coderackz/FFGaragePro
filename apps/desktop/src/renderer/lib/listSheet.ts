import type { ExportColumn, ExportSheet } from "../books/export";
import { formatDate } from "./format";

/** The most rows one Excel file takes (the server sends no more at once). */
export const MAX_ROWS = 10_000;
/** What everything matching a list's filters comes to (cancelled ones aside). */
export interface ListTotal { count: number; amountFils?: number; balanceFils?: number }

const day = (ymd: string) => formatDate(`${ymd}T00:00:00.000Z`);

/** A list as an Excel sheet: the dates it was filtered by under the title, and the total as its last row. */
export function listSheet({ title, range, columns, rows, total, amountKey, balanceKey }: {
  title: string; range: { from: string; to: string }; columns: ExportColumn[]; rows: Record<string, unknown>[]; total?: ListTotal; amountKey?: string; balanceKey?: string;
}): ExportSheet {
  const { from, to } = range;
  const subtitle = from && to ? `${day(from)} to ${day(to)}` : from ? `from ${day(from)}` : to ? `up to ${day(to)}` : undefined;
  const last: Record<string, unknown> = { [columns[0]!.key]: "Total" };
  if (amountKey && total?.amountFils !== undefined) last[amountKey] = total.amountFils;
  if (balanceKey && total?.balanceFils !== undefined) last[balanceKey] = total.balanceFils;
  return { title, ...(subtitle ? { subtitle } : {}), columns, rows: Object.keys(last).length > 1 ? [...rows, last] : rows };
}
