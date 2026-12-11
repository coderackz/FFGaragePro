import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { addDays, postEntry } from "../src/books/post";
import { postPending } from "../src/books/pending";
import { call, makeApp, setUp, type App } from "./helpers";

const A = SYSTEM_ACCOUNTS;
const RENT = "00000000-0000-4000-8000-0000000a6010";
const today = () => dubaiDate(new Date().toISOString());
const line = (accountId: string, debitFils: number, creditFils: number, vatBox?: string) => ({ accountId, debitFils, creditFils, ...(vatBox ? { vatBox } : {}) });
const RENT_PAID = [line(RENT, 5000, 0), line(A.bank.id, 0, 5000)];

async function books(posts = true) {
  const app = await makeApp(undefined, { postsBooks: posts });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: addDays(today(), -60) });
  const save = (body: Record<string, unknown>, id?: string) =>
    call(app, id ? "PUT" : "POST", id ? `/api/manual-journals/${id}` : "/api/manual-journals", owner, { status: "published", date: today(), narration: "Rent", lines: RENT_PAID, ...body });
  return { app, owner, save };
}
const entries = (app: App, id: string) =>
  app.db.all<{ post_key: string; date: string; narration: string }>("SELECT post_key, date, narration FROM journal_entries WHERE source_id = ? ORDER BY rowid", [id]);
const live = (app: App, id: string) => {
  postPending(app.db);
  return Object.fromEntries(app.db.all<{ code: string; d: number }>(
    `SELECT a.code, SUM(l.debit_fils - l.credit_fils) AS d FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id JOIN accounts a ON a.id = l.account_id
     WHERE e.source_id = ? GROUP BY a.code HAVING d <> 0`, [id]).map((r) => [r.code, r.d]));
};

describe("manual journals like Zoho", () => {
  it("publish posts once at the posting place", async () => {
    const { app, save } = await books();
    const res = await save({});
    expect(res.status).toBe(200);
    expect(res.body.journal).toMatchObject({ number: "MJ-00001", status: "published", totalFils: 5000, revision: 0 });
    postPending(app.db);
    postPending(app.db);
    expect(entries(app, res.body.journal.id).map((e) => e.post_key)).toEqual([`manual:${res.body.journal.id}`]);
  });

  it("a draft takes no number and posts nothing", async () => {
    const { app, save } = await books();
    const d = (await save({ status: "draft", lines: [line(RENT, 5000, 0)] })).body.journal;
    expect(d).toMatchObject({ number: null, status: "draft" });
    expect(live(app, d.id)).toEqual({});
    const p = await save({}, d.id);
    expect(p.body.journal).toMatchObject({ number: "MJ-00001", status: "published", revision: 0 });
  });

  it("linked PC can publish", async () => {
    const { app, save } = await books(false);
    const res = await save({});
    expect(res.status).toBe(200);
    expect(res.body.journal.status).toBe("published");
    expect(entries(app, res.body.journal.id)).toEqual([]);
  });

  it("edit keeps number and reposts", async () => {
    const { app, save } = await books();
    const j = (await save({})).body.journal;
    postPending(app.db);
    const res = await save({ narration: "Rent, December", lines: [line(RENT, 6000, 0), line(A.cash.id, 0, 6000)] }, j.id);
    expect(res.body.journal).toMatchObject({ number: "MJ-00001", revision: 1, narration: "Rent, December" });
    expect(live(app, j.id)).toEqual({ "6010": 6000, "1000": -6000 });
    expect(entries(app, j.id).map((e) => e.post_key)).toEqual([`manual:${j.id}`, `manual:${j.id}:rev1`, `manual:${j.id}:1`]);
  });

  it("delete reverses", async () => {
    const { app, owner, save } = await books();
    const j = (await save({})).body.journal;
    postPending(app.db);
    expect((await call(app, "DELETE", `/api/manual-journals/${j.id}`, owner)).status).toBe(200);
    expect(live(app, j.id)).toEqual({});
    expect((await call(app, "GET", "/api/manual-journals", owner)).body.journals).toEqual([]);
  });

  it("unbalanced refused at save", async () => {
    const { save } = await books();
    const res = await save({ lines: [line(RENT, 5000, 0), line(A.bank.id, 0, 4000)] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Debits and credits must be equal");
  });

  it("locked date refused", async () => {
    const { app, save } = await books();
    const j = (await save({ date: addDays(today(), -10) })).body.journal;
    app.db.run("INSERT INTO settings (key, value) VALUES ('books.lockDate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(addDays(today(), -5))]);
    expect((await save({ date: addDays(today(), -7) })).status).toBe(400);
    expect((await save({ date: today() }, j.id)).status).toBe(400);
  });

  it("reverse makes a new journal that can itself be deleted", async () => {
    const { app, owner, save } = await books();
    const j = (await save({})).body.journal;
    const res = await call(app, "POST", `/api/manual-journals/${j.id}/reverse`, owner, { date: today() });
    expect(res.status).toBe(200);
    const r = res.body.journal;
    expect(r).toMatchObject({ number: "MJ-00002", status: "published", reversesJournalId: j.id, narration: "Reversal of MJ-00001: Rent" });
    expect(r.lines.map((l: { debitFils: number; creditFils: number }) => [l.debitFils, l.creditFils])).toEqual([[0, 5000], [5000, 0]]);
    expect((await call(app, "GET", `/api/manual-journals/${j.id}`, owner)).body.journal.reversedBy).toEqual([{ id: r.id, number: "MJ-00002" }]);
    expect((await call(app, "POST", `/api/manual-journals/${j.id}/reverse`, owner, { date: today() })).status).toBe(409);
    postPending(app.db);
    expect({ ...live(app, j.id), ...live(app, r.id) }).toEqual({ "6010": -5000, "1020": 5000 });
    expect((await call(app, "DELETE", `/api/manual-journals/${r.id}`, owner)).status).toBe(200);
    expect(live(app, r.id)).toEqual({});
    expect((await call(app, "GET", `/api/manual-journals/${j.id}`, owner)).body.journal.reversedBy).toEqual([]);
  });

  it("migrated JV journal edits", async () => {
    const { app, save } = await books();
    const id = "legacy-1";
    postEntry(app.db, { date: today(), narration: "Old rent", sourceType: "manual", sourceId: id, postKey: `manual:${id}`, userId: null, lines: RENT_PAID.map((l) => ({ ...l, customerId: null, supplierId: null, documentId: null, memo: null, vatBox: null })) });
    app.db.run(
      `INSERT INTO manual_journals (id, series, seq, number, date, narration, lines_json, status, created_at, updated_at) VALUES (?, 'legacy', NULL, 'JV-00009', ?, 'Old rent', ?, 'published', 'x', 'x')`,
      [id, today(), JSON.stringify(RENT_PAID)],
    );
    postPending(app.db);
    expect(entries(app, id)).toHaveLength(1);
    const res = await save({ narration: "Old rent", lines: [line(RENT, 7000, 0), line(A.bank.id, 0, 7000)] }, id);
    expect(res.body.journal).toMatchObject({ number: "JV-00009", revision: 1 });
    expect(live(app, id)).toEqual({ "6010": 7000, "1020": -7000 });
    // New journals still number from MJ-00001.
    expect((await save({})).body.journal.number).toBe("MJ-00001");
  });

  it("VAT-tagged line keeps vatBox after edit", async () => {
    const { app, save } = await books();
    const j = (await save({ narration: "Other income", lines: [line(A.bank.id, 100000, 0), line(A.sales_other.id, 0, 100000, "4")] })).body.journal;
    postPending(app.db);
    await save({ narration: "Other income", lines: [line(A.bank.id, 120000, 0), line(A.sales_other.id, 0, 120000, "4")] }, j.id);
    postPending(app.db);
    const tagged = app.db.all<{ vat_box: string; credit_fils: number }>(
      `SELECT l.vat_box, l.credit_fils FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source_id = ? AND l.vat_box IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = e.id) AND e.edit_reversal = 0`, [j.id]);
    expect(tagged).toEqual([{ vat_box: "4", credit_fils: 120000 }]);
  });

  it("the older draft screens publish into manual journals", async () => {
    const { app, owner } = await books();
    const draft = (await call(app, "POST", "/api/books/drafts", owner, { date: today(), narration: "Rent", lines: RENT_PAID })).body.draft;
    expect((await call(app, "GET", "/api/manual-journals?status=draft", owner)).body.journals.map((j: { id: string }) => j.id)).toEqual([draft.id]);
    const posted = await call(app, "POST", `/api/books/drafts/${draft.id}/post`, owner);
    expect(posted.status).toBe(200);
    expect(posted.body.entry).toMatchObject({ sourceType: "manual", sourceId: draft.id, sourceNumber: "MJ-00001" });
  });
});
