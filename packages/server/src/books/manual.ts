import { dubaiDate, formatNumberOf, journalDraftSchema, manualJournalSchema, prefixOf, type JournalLineInput } from "@ffgp/shared";
import { z } from "zod";
import { audit } from "../audit";
import { newId, now, type Db } from "../db";
import { badRequest, conflict, notFound } from "../errors";
import { reserveNumber, takeNumber, type NumberSource } from "../numbering";
import { getSettings } from "../settings";
import { checkAccounts, checkNotLocked, getEntry, type EntryOut } from "./journals";
import { postContext } from "./pending";
import { liveEntry } from "./revisable";
import { postManualJournals } from "./rules";

interface Row {
  id: string; series: string; seq: number | null; number: string | null; date: string; narration: string; lines_json: string; status: "draft" | "published";
  revision: number; reverses_journal_id: string | null; deleted_at: string | null; created_by: string | null; created_by_name: string | null; created_at: string;
  updated_at: string;
}
const SELECT = "SELECT j.*, u.name AS created_by_name FROM manual_journals j LEFT JOIN users u ON u.id = j.created_by";
const row = (db: Db, id: string) => db.get<Row>(`${SELECT} WHERE j.id = ? AND j.deleted_at IS NULL`, [id]);
const lines = (j: { lines_json: string }) => {
  try {
    return JSON.parse(j.lines_json) as JournalLineInput[];
  } catch {
    return [];
  }
};

function out(db: Db, j: Row) {
  const ls = lines(j);
  const names = new Map(db.all<{ id: string; code: string; name: string }>("SELECT id, code, name FROM accounts").map((a) => [a.id, a]));
  return {
    id: j.id, number: j.number, date: j.date, narration: j.narration, status: j.status,
    lines: ls.map((l) => ({ ...l, code: names.get(l.accountId)?.code ?? "", name: names.get(l.accountId)?.name ?? "" })),
    totalFils: ls.reduce((s, l) => s + (l.debitFils ?? 0), 0), revision: j.revision, reversesJournalId: j.reverses_journal_id,
    reversedBy: db.all<{ id: string; number: string | null }>(
      "SELECT id, number FROM manual_journals WHERE reverses_journal_id = ? AND deleted_at IS NULL ORDER BY created_at", [j.id]),
    attachmentCount: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM attachments WHERE owner_type = 'manual_journal' AND owner_id = ?", [j.id])!.n,
    createdBy: j.created_by_name, createdAt: j.created_at, updatedAt: j.updated_at,
  };
}
export type ManualJournalOut = ReturnType<typeof out>;

export function getManualJournal(db: Db, id: string): ManualJournalOut | null {
  const j = row(db, id);
  return j ? out(db, j) : null;
}

export function listManualJournals(db: Db, q: { status?: string; q?: string; from?: string; to?: string }) {
  const search = q.q?.trim() ? `%${q.q.trim().toLowerCase()}%` : null;
  return db.all<Row>(
    `${SELECT} WHERE j.deleted_at IS NULL AND (:st IS NULL OR j.status = :st) AND (:from IS NULL OR j.date >= :from) AND (:to IS NULL OR j.date <= :to)
       AND (:q IS NULL OR lower(COALESCE(j.number, '')) LIKE :q OR lower(j.narration) LIKE :q)
     ORDER BY j.date DESC, j.created_at DESC LIMIT 500`,
    { st: q.status && q.status !== "all" ? q.status : null, from: q.from || null, to: q.to || null, q: search },
  ).map((j) => out(db, j));
}

/**
 * Saves a manual journal: a draft (needn't balance) or published (balanced, accounts checked, outside the lock; it takes
 * its number the first time). A published journal stays published; its old date must be open too. It posts at the
 * posting place (the cloud, or an unlinked PC) by reverse-and-repost; a linked PC can save it and it posts after sync.
 */
export async function saveManualJournal(db: Db, input: unknown, userId: string, numbers?: NumberSource, id?: string): Promise<ManualJournalOut> {
  const m = manualJournalSchema.parse(input);
  const was = id ? row(db, id) : undefined;
  if (id && !was) throw notFound("Journal not found");
  if (was?.status === "published" && m.status === "draft") throw badRequest("A published journal can't go back to being a draft");
  if (was?.status === "published") checkNotLocked(db, was.date);
  if (m.status === "published") {
    journalDraftSchema.parse({ date: m.date, narration: m.narration, lines: m.lines });
    checkAccounts(db, m.lines, false);
    checkNotLocked(db, m.date);
  }
  const needsNumber = m.status === "published" && !was?.number;
  const reserved = needsNumber ? await reserveNumber(numbers, "manual_journal") : null;
  const journalId = id ?? newId();
  db.tx(() => {
    let number: { series: string; seq: number | null; number: string | null } = { series: was?.series ?? "", seq: was?.seq ?? null, number: was?.number ?? null };
    if (needsNumber) {
      const { series, seq } = takeNumber(db, "manual_journal", reserved, numbers);
      number = { series, seq, number: formatNumberOf("manual_journal", seq, series, prefixOf(getSettings(db), "manual_journal")) };
    }
    const t = now();
    if (was) {
      db.run(
        `UPDATE manual_journals SET series = ?, seq = ?, number = ?, date = ?, narration = ?, lines_json = ?, status = ?, revision = revision + ?, updated_by = ?, updated_at = ?
         WHERE id = ?`,
        [number.series, number.seq, number.number, m.date, m.narration, JSON.stringify(m.lines), m.status, was.status === "published" ? 1 : 0, userId, t, journalId],
      );
    } else {
      db.run(
        `INSERT INTO manual_journals (id, series, seq, number, date, narration, lines_json, status, created_by, created_at, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [journalId, number.series, number.seq, number.number, m.date, m.narration, JSON.stringify(m.lines), m.status, userId, t, userId, t],
      );
    }
    audit(db, {
      action: was ? "item.edit" : "item.create", entity: "manual_journal", entityId: journalId,
      before: was ? { status: was.status, date: was.date, narration: was.narration, lines: lines(was) } : null,
      after: { status: m.status, number: number.number, date: m.date, narration: m.narration, lines: m.lines }, userId,
    });
  });
  return getManualJournal(db, journalId)!;
}

/** Deletes a journal: a draft for good; a published one leaves the lists (kept, marked deleted, so it syncs) and its entry is reversed. */
export function deleteManualJournal(db: Db, id: string, userId: string): void {
  const j = row(db, id);
  if (!j) throw notFound("Journal not found");
  if (j.status === "published") checkNotLocked(db, j.date);
  db.tx(() => {
    if (j.status === "draft") {
      db.run("DELETE FROM attachments WHERE owner_type = 'manual_journal' AND owner_id = ?", [id]);
      db.run("DELETE FROM manual_journals WHERE id = ?", [id]);
    } else {
      db.run("UPDATE manual_journals SET deleted_at = ?, deleted_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", [now(), userId, userId, now(), id]);
    }
    audit(db, { action: "item.delete", entity: "manual_journal", entityId: id, before: { status: j.status, number: j.number, date: j.date, narration: j.narration, lines: lines(j) }, after: null, userId });
  });
}

/** Whether deleting this journal takes "Delete & void in Books" (a published one does; a draft doesn't). */
export const isPublished = (db: Db, id: string) => row(db, id)?.status === "published";

/** A new draft like this journal, dated today. */
export function cloneManualJournal(db: Db, id: string, userId: string): Promise<ManualJournalOut> {
  const j = row(db, id);
  if (!j) throw notFound("Journal not found");
  return saveManualJournal(db, { status: "draft", date: dubaiDate(new Date().toISOString()), narration: j.narration, lines: lines(j) }, userId);
}

/** Reverses a published journal: a new published journal with debits and credits swapped, linked to it. */
export async function reverseManualJournal(db: Db, id: string, date: string, userId: string, numbers?: NumberSource): Promise<ManualJournalOut> {
  const j = row(db, id);
  if (!j) throw notFound("Journal not found");
  if (j.status !== "published") throw badRequest("Only a published journal can be reversed");
  if (db.get("SELECT 1 FROM manual_journals WHERE reverses_journal_id = ? AND deleted_at IS NULL", [id])) throw conflict("Already reversed");
  const r = await saveManualJournal(db, {
    status: "published", date, narration: `Reversal of ${j.number ?? "journal"}: ${j.narration}`.slice(0, 300),
    lines: lines(j).map((l) => ({ ...l, debitFils: l.creditFils, creditFils: l.debitFils })),
  }, userId, numbers);
  db.run("UPDATE manual_journals SET reverses_journal_id = ? WHERE id = ?", [id, r.id]);
  return getManualJournal(db, r.id)!;
}

const bulkSchema = z.object({ action: z.literal("delete"), ids: z.array(z.string().min(1)).min(1).max(200) });

/** Deletes several journals, each on its own: what was done, and what wasn't with why. */
export function bulkManualJournals(db: Db, input: unknown, userId: string) {
  const { ids } = bulkSchema.parse(input);
  const done: string[] = [];
  const failed: { id: string; number: string; reason: string }[] = [];
  for (const id of ids) {
    try {
      deleteManualJournal(db, id, userId);
      done.push(id);
    } catch (e) {
      failed.push({ id, number: db.get<{ n: string | null }>("SELECT number AS n FROM manual_journals WHERE id = ?", [id])?.n ?? "Draft", reason: (e as Error).message });
    }
  }
  return { done, failed };
}

/** Posts a journal now (at the posting place) and gives its live entry: for the older draft → post and reverse screens. */
export function postManualNow(db: Db, id: string): EntryOut {
  postManualJournals(postContext(db));
  const live = liveEntry(db, "manual", id);
  if (!live) {
    const failed = db.get<{ error: string }>("SELECT error FROM book_failures WHERE post_key = ? OR post_key LIKE ?", [`manual:${id}`, `manual:${id}:%`]);
    throw badRequest(failed?.error ?? "This journal is before the books start");
  }
  return getEntry(db, live.id)!;
}
