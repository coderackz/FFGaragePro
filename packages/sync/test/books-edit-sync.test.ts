import { afterEach, describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS as ACC } from "@ffgp/shared";
import { postPending } from "@ffgp/server";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { call, garageApp, setUp, twin, type App } from "./helpers";

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const RENT = "00000000-0000-4000-8000-0000000a6010";
const CHARGES = "00000000-0000-4000-8000-0000000a6030";
const today = () => dubaiDate(new Date().toISOString());
const daysAgo = (n: number) => dubaiDate(new Date(Date.now() - n * 86_400_000).toISOString());
const RENT_LINE = { accountId: RENT, description: "Bay rent", netFils: 10000 };

/** Two offline PCs (P1, P2) and the cloud, all copies of one garage with a supplier and one open bill (AED 105). */
async function garage() {
  const A = await garageApp(undefined, { numbers: { next: async () => null, offlineSeries: "P1" } });
  apps.push(A);
  const token = await setUp(A);
  await call(A, "PUT", "/api/settings/books", token, { startDate: daysAgo(60) });
  const supplier = (await call(A, "POST", "/api/suppliers", token, { name: "Al Quoz Properties" })).body.supplier;
  const bill = (await call(A, "POST", "/api/bills", token, { supplierId: supplier.id, supplierInvoiceNo: "R-1", billDate: daysAgo(5), lines: [RENT_LINE] })).body.bill;
  const B = await garageApp(twin(A.db), { numbers: { next: async () => null, offlineSeries: "P2" } });
  const C = await garageApp(twin(A.db));
  apps.push(B, C);
  installCapture(A.db, "local");
  installCapture(B.db, "local");
  installCapture(C.db, "cloud");
  const pull = (pc: App, code: string) => applyAtPc(pc.db, changesFor(C.db, Number(getState(pc.db, "last_pulled_seq") ?? 0), code));
  const sync = (pc: App, code: string) => {
    const entries = localChanges(pc.db, Number(getState(pc.db, "last_pushed_seq") ?? 0));
    const pushed = applyAtCloud(C.db, code, entries);
    postPending(C.db);
    if (entries.length) setState(pc.db, "last_pushed_seq", String(entries.at(-1)!.seq));
    return { pushed, pulled: pull(pc, code) };
  };
  const syncA = () => sync(A, "P1");
  const syncB = () => sync(B, "P2");
  const settle = (aFirst: boolean) => {
    const [first, second] = aFirst ? [syncA, syncB] : [syncB, syncA];
    first();
    second();
    first();
    second();
  };
  const saveBill = (app: App, body: Record<string, unknown>) =>
    call(app, "PUT", `/api/bills/${bill.id}`, token, { supplierId: supplier.id, supplierInvoiceNo: "R-1", billDate: daysAgo(5), lines: [RENT_LINE], ...body });
  const pay = (app: App, amountFils: number) =>
    call(app, "POST", "/api/supplier-payments", token, {
      supplierId: supplier.id, amountFils, method: "bank_transfer", paidFromAccountId: ACC.bank.id, allocations: [{ target: "bill", id: bill.id, amountFils }],
    });
  return { A, B, C, token, supplier, bill, syncA, syncB, settle, saveBill, pay };
}

type BillRow = { status: string; deleted_at: string | null; net_fils: number; vat_fils: number; gross_fils: number; lines_json: string; notes: string | null };
const billRow = (app: App, id: string) => app.db.get<BillRow>("SELECT status, deleted_at, net_fils, vat_fils, gross_fils, lines_json, notes FROM supplier_bills WHERE id = ?", [id])!;
const issues = (app: App, kind: string) =>
  app.db.all<{ row_id: string; message: string; for_device: string | null }>("SELECT row_id, message, for_device FROM sync_issues WHERE kind = ? ORDER BY rowid", [kind]);
const allocated = (app: App, billId: string) =>
  app.db.get<{ a: number | null }>("SELECT SUM(amount_fils) AS a FROM supplier_allocations WHERE target = 'bill' AND target_id = ?", [billId])!.a ?? 0;
const liveEntries = (app: App, id: string) =>
  app.db.all<{ post_key: string }>(
    "SELECT post_key FROM journal_entries e WHERE source_id = ? AND e.edit_reversal = 0 AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_id = e.id)", [id]);

describe("Books items edited on two computers", () => {
  it("bill edited on two PCs: later save wins whole lines", async () => {
    const g = await garage();
    // P1 changes the amount; P2 splits the bill into two lines with the same total (so its change carries only the lines).
    expect((await g.saveBill(g.A, { lines: [{ ...RENT_LINE, netFils: 12000 }] })).status).toBe(200);
    const split = [{ ...RENT_LINE, netFils: 6000 }, { accountId: CHARGES, description: "Service charge", netFils: 4000 }];
    expect((await g.saveBill(g.B, { lines: split })).status).toBe(200);
    g.settle(true);
    for (const app of [g.C, g.A, g.B]) {
      const b = billRow(app, g.bill.id);
      expect(JSON.parse(b.lines_json).map((l: { description: string; netFils: number }) => [l.description, l.netFils])).toEqual([["Bay rent", 6000], ["Service charge", 4000]]);
      expect([b.net_fils, b.vat_fils, b.gross_fils]).toEqual([10000, 500, 10500]);
    }
    expect(liveEntries(g.C, g.bill.id)).toHaveLength(1);
  });

  for (const aFirst of [true, false]) {
    it(`void vs pay offline → bill open, issue to voider (${aFirst ? "void" : "payment"} arrives first)`, async () => {
      const g = await garage();
      expect((await call(g.A, "POST", `/api/bills/${g.bill.id}/void`, g.token, { reason: "Entered twice" })).status).toBe(200);
      expect((await g.pay(g.B, 10500)).status).toBe(200);
      g.settle(aFirst);
      for (const app of [g.C, g.A, g.B]) expect(billRow(app, g.bill.id)).toMatchObject({ status: "posted", deleted_at: null });
      expect(allocated(g.C, g.bill.id)).toBe(10500);
      expect(issues(g.C, "void_undone")).toEqual([{ row_id: g.bill.id, message: "Bill R-1 was paid on another computer, so it is open again.", for_device: "P1" }]);
    });
  }

  it("delete vs pay offline → bill open again", async () => {
    const g = await garage();
    expect((await call(g.A, "DELETE", `/api/bills/${g.bill.id}`, g.token)).status).toBe(200);
    expect((await g.pay(g.B, 5000)).status).toBe(200);
    g.settle(true);
    expect(billRow(g.C, g.bill.id)).toMatchObject({ status: "posted", deleted_at: null });
    expect(billRow(g.A, g.bill.id).deleted_at).toBeNull();
    expect(issues(g.C, "void_undone")).toHaveLength(1);
  });

  it("two payments over-allocate one bill → trimmed, advance kept", async () => {
    const g = await garage();
    expect((await g.pay(g.A, 8000)).status).toBe(200);
    expect((await g.pay(g.B, 8000)).status).toBe(200);
    g.settle(true);
    for (const app of [g.C, g.A, g.B]) expect(allocated(app, g.bill.id)).toBe(10500);
    const p2 = g.C.db.get<{ id: string; number: string }>("SELECT id, number FROM supplier_payments WHERE number LIKE '%P2%'")!;
    const p2Allocated = g.C.db.get<{ a: number }>("SELECT SUM(amount_fils) AS a FROM supplier_allocations WHERE payment_id = ?", [p2.id])!.a;
    expect(p2Allocated).toBe(2500);
    expect(issues(g.C, "allocation_trimmed")).toEqual([{ row_id: p2.id, message: `AED 55.00 of payment ${p2.number} no longer fit bill R-1; it stays as an advance.`, for_device: "P2" }]);
    // Both payments stand in full: the supplier is AED 55 in advance.
    const balance = (await call(g.C, "GET", `/api/suppliers/${g.supplier.id}`, g.token)).body.supplier.balanceFils;
    expect(balance).toBe(10500 - 16000);
  });

  it("edit vs delete → stays deleted, issue", async () => {
    const g = await garage();
    expect((await call(g.A, "DELETE", `/api/bills/${g.bill.id}`, g.token)).status).toBe(200);
    expect((await g.saveBill(g.B, { notes: "Checked" })).status).toBe(200);
    g.settle(true);
    for (const app of [g.C, g.A, g.B]) expect(billRow(app, g.bill.id).deleted_at).not.toBeNull();
    expect(issues(g.C, "edit_on_deleted")).toEqual([{ row_id: g.bill.id, message: "Bill R-1 had been deleted on another computer, so changes from P2 were not applied.", for_device: "P2" }]);
    expect(liveEntries(g.C, g.bill.id)).toEqual([]);
  });

  for (const what of ["bill", "journal"] as const) {
    it(`a draft ${what} deleted on one PC after another published it stays, with an issue`, async () => {
      const g = await garage();
      const draftBody = what === "bill"
        ? { supplierId: g.supplier.id, supplierInvoiceNo: "D-1", billDate: today(), status: "draft", lines: [RENT_LINE] }
        : { status: "draft", date: today(), narration: "Rent", lines: [{ accountId: RENT, debitFils: 5000, creditFils: 0 }, { accountId: ACC.bank.id, debitFils: 0, creditFils: 5000 }] };
      const url = what === "bill" ? "/api/bills" : "/api/manual-journals";
      const draft = (await call(g.A, "POST", url, g.token, draftBody)).body[what];
      g.syncA();
      g.syncB();
      expect((await call(g.B, "PUT", `${url}/${draft.id}`, g.token, { ...draftBody, status: what === "bill" ? "posted" : "published" })).status).toBe(200);
      expect((await call(g.A, "DELETE", `${url}/${draft.id}`, g.token)).status).toBe(200);
      g.settle(false);
      const table = what === "bill" ? "supplier_bills" : "manual_journals";
      for (const app of [g.C, g.A, g.B]) expect(app.db.get(`SELECT status FROM ${table} WHERE id = ?`, [draft.id])).toEqual({ status: what === "bill" ? "posted" : "published" });
      expect(liveEntries(g.C, draft.id)).toHaveLength(1);
      if (what === "bill") expect(g.A.db.all("SELECT description FROM supplier_bill_lines WHERE bill_id = ?", [draft.id])).toEqual([{ description: "Bay rent" }]);
      expect(issues(g.C, "delete_refused")).toEqual([{
        row_id: draft.id, message: `${what === "bill" ? "Bill D-1" : `Journal ${g.C.db.get<{ number: string }>("SELECT number FROM manual_journals WHERE id = ?", [draft.id])!.number}`} had been entered on another computer, so deleting it on P1 was undone.`, for_device: "P1",
      }]);
    });
  }

  it("bill lines rebuilt on PC after sync", async () => {
    const g = await garage();
    await g.saveBill(g.A, { lines: [{ ...RENT_LINE, netFils: 7000 }, { accountId: CHARGES, description: "Fee", netFils: 300, vat: "none" }] });
    g.syncA();
    g.syncB();
    const lines = (app: App) => app.db.all("SELECT description, net_fils FROM supplier_bill_lines WHERE bill_id = ? ORDER BY position", [g.bill.id]);
    expect(lines(g.C)).toEqual([{ description: "Bay rent", net_fils: 7000 }, { description: "Fee", net_fils: 300 }]);
    expect(lines(g.B)).toEqual(lines(g.C));
  });

  it("manual journal published offline on a PC posts at the cloud once", async () => {
    const g = await garage();
    const res = await call(g.A, "POST", "/api/manual-journals", g.token, {
      status: "published", date: today(), narration: "Rent", lines: [{ accountId: RENT, debitFils: 5000, creditFils: 0 }, { accountId: ACC.bank.id, debitFils: 0, creditFils: 5000 }],
    });
    expect(res.status).toBe(200);
    expect(res.body.journal.number).toMatch(/^MJ-/);
    g.syncA();
    g.syncA();
    g.syncB();
    expect(g.C.db.all("SELECT post_key FROM journal_entries WHERE source_id = ?", [res.body.journal.id])).toEqual([{ post_key: `manual:${res.body.journal.id}` }]);
    expect(g.B.db.get("SELECT number, status FROM manual_journals WHERE id = ?", [res.body.journal.id])).toEqual({ number: res.body.journal.number, status: "published" });
  });

  it("an expense edited on a PC reposts at the cloud", async () => {
    const g = await garage();
    const x = (await call(g.A, "POST", "/api/expenses", g.token, { date: today(), paidFromAccountId: ACC.cash.id, lines: [{ accountId: CHARGES, description: "Fuel", netFils: 1000 }] })).body.expense;
    g.syncA();
    await call(g.A, "PUT", `/api/expenses/${x.id}`, g.token, { date: today(), paidFromAccountId: ACC.cash.id, lines: [{ accountId: CHARGES, description: "Fuel", netFils: 2000 }] });
    g.syncA();
    const net = g.C.db.get<{ d: number }>(
      `SELECT SUM(l.debit_fils - l.credit_fils) AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.source_id = ? AND l.account_id = ?`, [x.id, ACC.cash.id])!.d;
    expect(net).toBe(-2100);
  });
});
