import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS as A } from "@ffgp/shared";
import { addDays, type PostLine } from "../src/books/post";
import { postContext } from "../src/books/pending";
import { fingerprint, liveEntry, postRevisable, type Wanted } from "../src/books/revisable";
import { hideEditHistory } from "../src/books/history";
import { call, makeApp, setUp, type App } from "./helpers";

const RENT = "00000000-0000-4000-8000-0000000a6010";
const today = () => dubaiDate(new Date().toISOString());
const d = (n: number) => addDays(today(), n);

async function books() {
  const app = await makeApp(undefined, { postsBooks: true });
  const owner = await setUp(app);
  await call(app, "PUT", "/api/settings/books", owner, { startDate: d(-90) });
  const run = (wanted: Wanted | null) => {
    const c = postContext(app.db);
    return app.db.tx(() => postRevisable(c, { sourceType: "expense", sourceId: "x1", keyBase: "expense:x1", narration: "EX-1: Rent", wanted }));
  };
  const entries = () =>
    app.db.all<{ id: string; date: string; post_key: string; edit_reversal: number; reverses_id: string | null }>(
      "SELECT id, date, post_key, edit_reversal, reverses_id FROM journal_entries WHERE post_key LIKE 'expense:x1%' ORDER BY rowid",
    );
  const balances = () =>
    Object.fromEntries(app.db.all<{ account_id: string; b: number }>(
      "SELECT account_id, SUM(debit_fils - credit_fils) AS b FROM journal_lines GROUP BY account_id HAVING b <> 0",
    ).map((r) => [r.account_id, r.b]));
  return { app, owner, run, entries, balances };
}

const lock = (app: App, day: string) =>
  app.db.run("INSERT INTO settings (key, value) VALUES ('books.lockDate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(day)]);

const rent = (fils: number, date = d(-10)): Wanted => ({
  date,
  lines: [{ accountId: RENT, debitFils: fils, creditFils: 0 }, { accountId: A.cash.id, debitFils: 0, creditFils: fils }] as PostLine[],
});

describe("reverse-and-repost core", () => {
  it("fingerprint ignores line order and zero lines", () => {
    const a = rent(500);
    const b: Wanted = { date: a.date, lines: [...a.lines].reverse().concat([{ accountId: A.vat_input.id, debitFils: 0, creditFils: 0 }]) };
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(fingerprint(rent(501)));
    expect(fingerprint(a)).not.toBe(fingerprint(rent(500, d(-11))));
  });

  it("first post", async () => {
    const { app, run, entries } = await books();
    expect(run(rent(500))).toBe(1);
    const [e] = entries();
    expect(e!.post_key).toBe("expense:x1:0");
    expect(app.db.get("SELECT fingerprint FROM journal_entries WHERE id = ?", [e!.id])).toEqual({ fingerprint: fingerprint(rent(500)) });
    expect(liveEntry(app.db, "expense", "x1")?.id).toBe(e!.id);
  });

  it("same content posts nothing", async () => {
    const { run, entries } = await books();
    run(rent(500));
    expect(run(rent(500))).toBe(0);
    expect(entries()).toHaveLength(1);
  });

  it("changed content reverses and reposts", async () => {
    const { run, entries, balances } = await books();
    run(rent(500, d(-10)));
    expect(run(rent(800, d(-5)))).toBe(2);
    const [first, rev, again] = entries();
    expect(rev).toMatchObject({ edit_reversal: 1, reverses_id: first!.id, date: d(-10) });
    expect(again).toMatchObject({ edit_reversal: 0, date: d(-5) });
    expect(balances()).toEqual({ [RENT]: 800, [A.cash.id]: -800 });
  });

  it("several edits post once", async () => {
    const { run, entries, balances } = await books();
    run(rent(500));
    // B then C before the posting place catches up: only the final content posts.
    expect(run(rent(900))).toBe(2);
    expect(entries()).toHaveLength(3);
    expect(balances()).toEqual({ [RENT]: 900, [A.cash.id]: -900 });
  });

  it("delete reverses", async () => {
    const { app, run, entries, balances } = await books();
    run(rent(500));
    expect(run(null)).toBe(1);
    expect(entries()[1]).toMatchObject({ edit_reversal: 1 });
    expect(liveEntry(app.db, "expense", "x1")).toBeNull();
    expect(balances()).toEqual({});
    expect(run(null)).toBe(0);
  });

  it("a legacy entry (no fingerprint, key without a counter) counts as posted", async () => {
    const { app, run, entries } = await books();
    run(rent(500));
    app.db.run("UPDATE journal_entries SET fingerprint = NULL, post_key = 'expense:x1' WHERE post_key = 'expense:x1:0'");
    expect(run(rent(500))).toBe(0);
    expect(run(rent(600))).toBe(2);
    expect(entries().map((e) => e.post_key)).toEqual(["expense:x1", "expense:x1:rev1", "expense:x1:1"]);
  });

  it("a legacy entry posted late (books were locked) compares by its own date", async () => {
    const { app, run } = await books();
    lock(app, d(-20));
    run(rent(500, d(-30)));
    expect(app.db.get("SELECT date, original_date FROM journal_entries")).toEqual({ date: d(-19), original_date: d(-30) });
    app.db.run("UPDATE journal_entries SET fingerprint = NULL");
    expect(run(rent(500, d(-30)))).toBe(0);
  });

  it("late edit pair is visible", async () => {
    const { app, run } = await books();
    run(rent(500, d(-30)));
    lock(app, d(-20));
    expect(run(rent(700, d(-10)))).toBe(2);
    const shown = app.db.all<{ post_key: string; date: string }>(`SELECT e.post_key, e.date FROM journal_entries e WHERE ${hideEditHistory("e")} ORDER BY e.rowid`);
    expect(shown).toEqual([
      { post_key: "expense:x1:0", date: d(-30) },
      { post_key: "expense:x1:rev1", date: d(-19) },
      { post_key: "expense:x1:1", date: d(-10) },
    ]);
  });

  it("same-date pair hidden", async () => {
    const { app, run } = await books();
    run(rent(500));
    run(rent(700));
    const shown = app.db.all<{ post_key: string }>(`SELECT e.post_key FROM journal_entries e WHERE ${hideEditHistory("e")}`);
    expect(shown).toEqual([{ post_key: "expense:x1:1" }]);
  });
});
