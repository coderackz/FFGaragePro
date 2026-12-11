import { createHash } from "node:crypto";
import type { Db } from "../db";
import type { PostCtx } from "./rules";
import type { PostLine, SourceType } from "./post";

/**
 * Items people edit and delete (bills, expenses, supplier payments, manual journals): the books follow by
 * reverse-and-repost. The entry an item last posted carries a fingerprint of what it posted; when the item now wants
 * something else (or nothing: deleted, voided), that entry is reversed (an edit reversal, dated where it sits) and the
 * item posts afresh. Several edits between runs post once, from the final state. Posted entries never change.
 */
export interface Wanted {
  /** YYYY-MM-DD: the item's own date. */
  date: string;
  lines: PostLine[];
}

const lineKey = (l: PostLine) =>
  [l.accountId, l.debitFils, l.creditFils, l.customerId ?? "", l.supplierId ?? "", l.documentId ?? "", l.vatBox ?? "", l.assetId ?? "", l.memo ?? ""].join("\u0001");

/** What an entry says, regardless of line order and zero lines (which never post). `extra`: what else counts (a number). */
export function fingerprint(w: Wanted, extra = ""): string {
  const lines = w.lines.filter((l) => l.debitFils !== 0 || l.creditFils !== 0).map(lineKey).sort();
  return createHash("sha256").update(JSON.stringify([w.date, extra, lines])).digest("hex");
}

export interface LiveEntry {
  id: string;
  /** Where it sits in the books (a late entry: the first open day). */
  date: string;
  /** The item's own date it was posted for. */
  forDate: string;
  fingerprint: string | null;
  vatNetFils: number | null;
  lines: PostLine[];
}

/** The entry this item last posted that nothing has reversed, or null. */
export function liveEntry(db: Db, sourceType: SourceType, sourceId: string): LiveEntry | null {
  const e = db.get<{ id: string; date: string; original_date: string | null; fingerprint: string | null; vat_net_fils: number | null }>(
    `SELECT e.id, e.date, e.original_date, e.fingerprint, e.vat_net_fils FROM journal_entries e
     WHERE e.source_type = ? AND e.source_id = ? AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = e.id)
     ORDER BY e.rowid DESC LIMIT 1`,
    [sourceType, sourceId],
  );
  if (!e) return null;
  const lines = db.all<{ account_id: string; debit_fils: number; credit_fils: number; customer_id: string | null; supplier_id: string | null; document_id: string | null; memo: string | null; vat_box: string | null; asset_id: string | null }>(
    "SELECT account_id, debit_fils, credit_fils, customer_id, supplier_id, document_id, memo, vat_box, asset_id FROM journal_lines WHERE entry_id = ? ORDER BY position",
    [e.id],
  ).map((l): PostLine => ({
    accountId: l.account_id, debitFils: l.debit_fils, creditFils: l.credit_fils, customerId: l.customer_id, supplierId: l.supplier_id, documentId: l.document_id,
    memo: l.memo, vatBox: l.vat_box as PostLine["vatBox"], assetId: l.asset_id,
  }));
  return { id: e.id, date: e.date, forDate: e.original_date ?? e.date, fingerprint: e.fingerprint, vatNetFils: e.vat_net_fils, lines };
}

export interface RevisableItem {
  sourceType: SourceType;
  sourceId: string;
  /** e.g. `supplier_bill:<id>`; an entry posted before items were editable has exactly this key. */
  keyBase: string;
  narration: string;
  /** What the item posts now; null when deleted or voided. */
  wanted: Wanted | null;
  /** More that counts as a change besides date and lines (a manual journal's narration). */
  extra?: string;
  /** Box 9 of the VAT return (bills and expenses): the VAT-bearing net it posts now. */
  vatNetFils?: number;
}

/** Brings one item's books in line with it. Returns the number of entries posted (0, 1 or 2). */
export function postRevisable(c: PostCtx, item: RevisableItem): number {
  const live = liveEntry(c.db, item.sourceType, item.sourceId);
  const want = item.wanted && item.wanted.lines.some((l) => l.debitFils !== 0 || l.creditFils !== 0) ? item.wanted : null;
  const fp = want ? fingerprint(want, item.extra) : null;
  if (live) {
    // An entry from before items were editable has no fingerprint: what it posted, for the date it was for.
    const was = live.fingerprint ?? fingerprint({ date: live.forDate, lines: live.lines }, item.extra);
    if (was === fp) return 0;
  } else if (!want) return 0;
  const n = c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries WHERE post_key = ? OR post_key LIKE ?", [item.keyBase, `${item.keyBase}:%`])!.n;
  let posted = 0;
  if (live) {
    const ok = c.post({
      date: live.date, narration: `Changed: ${item.narration}`, sourceType: "reversal", sourceId: item.sourceId, reversesId: live.id, editReversal: true,
      postKey: `${item.keyBase}:rev${n}`, userId: null, vatNetFils: live.vatNetFils === null ? null : -live.vatNetFils,
      lines: live.lines.map((l) => ({ ...l, debitFils: l.creditFils, creditFils: l.debitFils })),
    });
    // The reversal couldn't post (recorded for Books health): leave the item as it stands until it can.
    if (!ok) return 0;
    posted++;
  }
  if (want && c.post({
    date: want.date, narration: item.narration, sourceType: item.sourceType, sourceId: item.sourceId, postKey: n === 0 ? item.keyBase : `${item.keyBase}:${n}`, userId: null,
    lines: want.lines, fingerprint: fp!, vatNetFils: item.vatNetFils ?? null,
  })) posted++;
  return posted;
}

/** Whether an item's books now say what it wants (so it needn't be looked at again). */
export function inLine(db: Db, item: RevisableItem): boolean {
  const live = liveEntry(db, item.sourceType, item.sourceId);
  const want = item.wanted && item.wanted.lines.some((l) => l.debitFils !== 0 || l.creditFils !== 0) ? item.wanted : null;
  if (!live) return !want;
  if (!want) return false;
  return (live.fingerprint ?? fingerprint({ date: live.forDate, lines: live.lines }, item.extra)) === fingerprint(want, item.extra);
}
