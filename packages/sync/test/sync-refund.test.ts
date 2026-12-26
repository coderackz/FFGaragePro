import { afterEach, describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS as ACC } from "@ffgp/shared";
import { creditShortFils, customerBalance, heldCreditFils, postPending } from "@ffgp/server";
import { applyAtCloud, applyAtPc, changesFor, getState, installCapture, localChanges, setState } from "../src/index";
import { approveJob } from "../../server/test/helpers";
import { call, garageApp, setUp, twin, type App } from "./helpers";

/**
 * Cancelling a paid invoice offline, refereed by the cloud: held credit for a corrected draft spent on another PC, and
 * the same paid invoice cancelled (refunded or re-issued) on two PCs.
 */

const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const T = 90_000;
const LABOUR = { kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 10000, discountPct: 0 };
const today = () => dubaiDate(new Date().toISOString());

/** Two offline PCs (P1, P2) of one garage and its cloud, all copies of the same data, capture on each. */
/** `cursor: false`: pushes without the pull cursor (the cloud falls back to when the changes were made). */
async function garage(seed?: (app: App, token: string) => Promise<void>, o: { cursor?: boolean } = {}) {
  const A = await garageApp(undefined, { numbers: { next: async () => null, offlineSeries: "P1" } });
  apps.push(A);
  const token = await setUp(A);
  await seed?.(A, token);
  const B = await garageApp(twin(A.db), { numbers: { next: async () => null, offlineSeries: "P2" } });
  const C = await garageApp(twin(A.db));
  apps.push(B, C);
  installCapture(A.db, "local");
  installCapture(B.db, "local");
  installCapture(C.db, "cloud");
  const pull = (pc: App, code: string) => applyAtPc(pc.db, changesFor(C.db, Number(getState(pc.db, "last_pulled_seq") ?? 0), code));
  const sync = (pc: App, code: string) => {
    const entries = localChanges(pc.db, Number(getState(pc.db, "last_pushed_seq") ?? 0));
    // As the client does: it says how far it had pulled (it pushes before it pulls).
    const pushed = applyAtCloud(C.db, code, entries, o.cursor === false ? undefined : Number(getState(pc.db, "last_pulled_seq") ?? 0));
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
  return { A, B, C, token, syncA, syncB, settle };
}

const issues = (app: App, kind?: string) =>
  app.db.all<{ kind: string; table_name: string; row_id: string; message: string; for_device: string | null }>(
    `SELECT kind, table_name, row_id, message, for_device FROM sync_issues ${kind ? "WHERE kind = ?" : ""} ORDER BY rowid`, kind ? [kind] : [],
  );
const numberOf = (app: App, id: string) => app.db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [id])!.number;
const money = (app: App, id: string) =>
  app.db.get<{ customer_id: string; status: string; gross_fils: number; paid_fils: number; credited_fils: number; held_fils: number }>(
    "SELECT customer_id, status, gross_fils, paid_fils, credited_fils, held_fils FROM documents WHERE id = ?", [id],
  )!;
const owed = (app: App, id: string) => {
  const d = money(app, id);
  return d.gross_fils - d.credited_fils - d.paid_fils;
};
const invoice = async (app: App, t: string, customerId: string) => {
  const d = (await call(app, "POST", "/api/documents", t, { type: "invoice", customerId, lines: [LABOUR] })).body.document;
  expect((await call(app, "POST", `/api/documents/${d.id}/issue`, t, {})).status).toBe(200);
  return d.id as string;
};
const pay = async (app: App, t: string, customerId: string, amountFils: number) => {
  const res = await call(app, "POST", "/api/receipts", t, { customerId, amountFils, method: "cash" });
  expect(res.status).toBe(200);
  return res.body.receipt.id as string;
};
const useCredit = async (app: App, t: string, receiptId: string, documentId: string, amountFils: number) => {
  const res = await call(app, "POST", `/api/receipts/${receiptId}/allocations`, t, { allocations: [{ documentId, amountFils }] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const customer = async (app: App, t: string, name: string) =>
  (await call(app, "POST", "/api/customers", t, { name, phone: `050 ${name.length}`, creditAllowed: true })).body.customer.id as string;

describe("held credit used on another PC", () => {
  /**
   * Ahmed has an advance (R0) and a paid invoice. P1 cancels and re-issues it (the draft holds the 10500 paid) and uses the
   * rest of Ahmed's credit, the advance, on INV3. P2, not knowing, uses the same advance on INV2 and syncs first. P1 then
   * issues the corrected invoice: at the cloud Ahmed has used 10500 more than he had, so the corrected invoice gives it back
   * and still owes it.
   */
  for (const p2First of [true, false]) it(`the corrected invoice still owes what was used elsewhere (${p2First ? "P2" : "P1"} syncs first)`, async () => {
    let ahmed = "";
    let r0 = "";
    let inv1 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      r0 = await pay(app, t, ahmed, 10500);
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    expect(money(A, inv1).paid_fils).toBe(10500);
    const res = await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong prices", money: "reissue" });
    expect(res.status).toBe(200);
    const draft = res.body.correctedId as string;
    expect(money(A, draft).held_fils).toBe(10500);
    await useCredit(A, token, r0, inv3, 10500);
    await useCredit(B, token, r0, inv2, 10500);
    if (p2First) g.syncB();
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    // On P1 it was paid from the held money.
    expect(owed(A, draft)).toBe(0);
    g.syncA();
    g.syncB();
    g.syncA();

    const number = numberOf(C, draft);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ status: "issued", paid_fils: 0, held_fils: 0 });
      expect(owed(app, draft)).toBe(10500);
      expect(owed(app, inv2)).toBe(0);
      expect(owed(app, inv3)).toBe(0);
      // Paid 21000, invoiced 31500 that stands: owes 10500, no credit.
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 10500, creditFils: 0 });
      expect(heldCreditFils(app.db, ahmed)).toBe(0);
    }
    expect(issues(C, "held_credit_short").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} couldn't take AED 105.00 of held credit: it was used on another PC. ${number} still owes AED 105.00.`, "P1"],
    ]);
    // Issuing it elsewhere first isn't an edit of an issued invoice: nothing was refused.
    expect(issues(C, "frozen_invoice")).toEqual([]);
    expect(issues(C, "apply_failed")).toEqual([]);
    // Syncing again changes nothing more.
    const count = C.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM receipt_allocations")!.n;
    g.settle(true);
    expect(C.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM receipt_allocations")!.n).toBe(count);
    expect(issues(C, "held_credit_short")).toHaveLength(1);
  }, T);

  /**
   * The same, with the corrected invoice made out to Karim: P1 moved Ahmed's held money to Karim at issue (a credit transfer
   * and Ahmed's receipt put against Karim's invoice), but P2 had used Ahmed's credit meanwhile. Karim's invoice counts as the
   * use of the moved money: what Ahmed no longer had goes back to him, and Karim's invoice still owes it.
   */
  it("moved to another customer: the corrected invoice still owes it and the credit moved back", async () => {
    let ahmed = "";
    let karim = "";
    let r0 = "";
    let inv1 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      karim = await customer(app, t, "Karim");
      r0 = await pay(app, t, ahmed, 10500);
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    const res = await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong customer", money: "reissue" });
    expect(res.status).toBe(200);
    const draft = res.body.correctedId as string;
    await useCredit(A, token, r0, inv3, 10500);
    expect((await call(A, "PATCH", `/api/documents/${draft}`, token, { customerId: karim })).status).toBe(200);
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    expect(owed(A, draft)).toBe(0);
    expect(A.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM credit_transfers")!.n).toBe(1);
    await useCredit(B, token, r0, inv2, 10500);
    g.settle(false);

    const number = numberOf(C, draft);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ customer_id: karim, status: "issued", paid_fils: 0 });
      expect(owed(app, draft)).toBe(10500);
      expect(owed(app, inv2)).toBe(0);
      expect(owed(app, inv3)).toBe(0);
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 0, creditFils: 0 });
      expect(customerBalance(app.db, karim)).toMatchObject({ balanceFils: 10500, creditFils: 0 });
      // The 10500 moved to Karim came back to Ahmed.
      const net = app.db.get<{ n: number }>(
        "SELECT COALESCE(SUM(CASE WHEN to_customer_id = ? THEN amount_fils ELSE -amount_fils END), 0) AS n FROM credit_transfers", [karim],
      )!.n;
      expect(net).toBe(0);
    }
    expect(issues(C, "held_credit_short").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} couldn't take AED 105.00 of held credit: it was used on another PC. ${number} still owes AED 105.00.`, "P1"],
    ]);
    expect(issues(C, "apply_failed")).toEqual([]);
    // The books: every transfer is posted, and Ahmed's and Karim's receivables agree with their balances.
    expect(postPending(C.db)).toBe(0);
  }, T);

  /**
   * P1 hears of P2's use of the credit before it issues the corrected invoice (moved to Karim): it moves and takes only
   * what Ahmed still has, the rest stays owed on P1 already, and the cloud takes the issue as it is (nothing refused).
   */
  it("issued after hearing of the credit used elsewhere: it takes what's left, nothing to referee", async () => {
    let ahmed = "";
    let karim = "";
    let r0 = "";
    let inv1 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      karim = await customer(app, t, "Karim");
      r0 = await pay(app, t, ahmed, 10500);
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    const draft = (await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong customer", money: "reissue" })).body.correctedId as string;
    await useCredit(A, token, r0, inv3, 10500);
    await useCredit(B, token, r0, inv2, 5000);
    g.syncB();
    g.syncA();
    expect((await call(A, "PATCH", `/api/documents/${draft}`, token, { customerId: karim })).status).toBe(200);
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    g.settle(true);

    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ customer_id: karim, status: "part_paid", paid_fils: 5500, held_fils: 0 });
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 5500, creditFils: 0 });
      expect(customerBalance(app.db, karim)).toMatchObject({ balanceFils: 5000, creditFils: 0 });
      expect(owed(app, inv2)).toBe(5500);
      expect(owed(app, inv3)).toBe(0);
    }
    expect(issues(C)).toEqual([]);
  }, T);

  /**
   * A corrected draft issued to Ahmed on P1 and, on P2, moved to Karim and issued there. P1's issue arrives first: the
   * invoice is Ahmed's (an issued invoice's customer is frozen at the cloud), so P2's credit transfer to Karim no longer
   * stands (it is moved back) and its second payment of the invoice is taken off again.
   */
  it("issued on one PC and moved to another customer and issued on another: the first issue stands, the transfer is undone", async () => {
    let ahmed = "";
    let karim = "";
    let draft = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      karim = await customer(app, t, "Karim");
      const inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      const res = await call(app, "POST", `/api/documents/${inv1}/cancel`, t, { remark: "Wrong prices", money: "reissue" });
      expect(res.status).toBe(200);
      draft = res.body.correctedId;
    });
    const { A, B, C, token } = g;
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    expect((await call(B, "PATCH", `/api/documents/${draft}`, token, { customerId: karim })).status).toBe(200);
    expect((await call(B, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    expect(B.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM credit_transfers")!.n).toBe(1);
    g.settle(true);

    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ customer_id: ahmed, status: "paid", paid_fils: 10500 });
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 0, creditFils: 0 });
      expect(customerBalance(app.db, karim)).toMatchObject({ balanceFils: 0, creditFils: 0 });
      const net = app.db.get<{ n: number }>(
        "SELECT COALESCE(SUM(CASE WHEN to_customer_id = ? THEN amount_fils ELSE -amount_fils END), 0) AS n FROM credit_transfers", [karim],
      )!.n;
      expect(net).toBe(0);
      expect(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM credit_transfers")!.n).toBe(2);
    }
    expect(issues(C, "frozen_invoice").map((i) => [i.row_id, i.for_device])).toEqual([[draft, "P2"]]);
    expect(issues(C, "held_credit_short")).toEqual([]);
    expect(issues(C, "apply_failed")).toEqual([]);
    expect(postPending(C.db)).toBe(0);
  }, T);
});

describe("only held credit settled in this push is taken back", () => {
  const onInvoice = (app: App, receiptId: string, documentId: string) => app.db.get<{ n: number }>(
    "SELECT COALESCE(SUM(amount_fils), 0) AS n FROM receipt_allocations WHERE receipt_id = ? AND document_id = ?", [receiptId, documentId],
  )!.n;

  /**
   * Ahmed's corrected invoice was issued and paid long before (no held credit anywhere). The PCs then put the same advance
   * against two invoices offline: a plain double use, as before this feature. The old corrected invoice isn't touched and
   * nothing blames held credit.
   */
  for (const aFirst of [true, false]) it(`a plain double use of a receipt leaves an old corrected invoice alone (${aFirst ? "P1" : "P2"} first)`, async () => {
    let ahmed = "";
    let inv1 = "";
    let r0 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      r0 = await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    // The correction is made and issued with sync on, and both PCs hear of it before they split.
    const draft = (await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong prices", money: "reissue" })).body.correctedId as string;
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    g.syncA();
    g.syncB();
    expect(money(B, draft)).toMatchObject({ status: "paid", paid_fils: 10500 });
    expect(C.db.get(`SELECT 1 FROM change_log WHERE table_name = 'documents' AND row_id = ? AND changed LIKE '%"held_fils"%'`, [draft])).toBeDefined();
    await useCredit(A, token, r0, inv2, 10500);
    await useCredit(B, token, r0, inv3, 10500);
    g.settle(aFirst);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ status: "paid", paid_fils: 10500 });
      expect(owed(app, inv2)).toBe(0);
      expect(owed(app, inv3)).toBe(0);
    }
    expect(issues(C)).toEqual([]);
  }, T);

  /**
   * P1 made and issued the correction itself and synced; nothing from elsewhere came back to it, so its pull cursor is
   * still before its own settlement. The cloud and P2 then use the same receipt twice (a plain double use), and P1 later
   * pushes an unrelated payment: P1's own settlement isn't one it couldn't have known of, so the correction stays paid.
   */
  for (const cursor of [true, false]) it(`a PC's own earlier settlement is never unseen (${cursor ? "with" : "without"} its pull cursor)`, async () => {
    let ahmed = "";
    let inv1 = "";
    let r5 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      r5 = await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    }, { cursor });
    const { A, B, C, token } = g;
    const draft = (await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong prices", money: "reissue" })).body.correctedId as string;
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    g.syncA();
    g.syncB();
    const settledAt = C.db.get<{ seq: number }>(
      `SELECT seq FROM change_log WHERE table_name = 'documents' AND row_id = ? AND changed LIKE '%"held_fils"%' ORDER BY seq DESC LIMIT 1`, [draft],
    )!.seq;
    expect(Number(getState(A.db, "last_pulled_seq") ?? 0)).toBeLessThan(settledAt);
    await useCredit(C, token, r5, inv3, 10500);
    await useCredit(B, token, r5, inv2, 10500);
    g.syncB();
    await new Promise((r) => setTimeout(r, 20));
    await pay(A, token, ahmed, 1000);
    g.syncA();
    g.settle(true);
    for (const app of [A, B, C]) expect(money(app, draft)).toMatchObject({ status: "paid", paid_fils: 10500 });
    expect(issues(C, "held_credit_short")).toEqual([]);
    expect(issues(C, "apply_failed")).toEqual([]);
  }, T);

  /**
   * The correction is made and issued at the cloud itself (staff use the cloud app), with Ahmed's other credit used there
   * too; P2, offline, uses the same advance. The cloud's corrected invoice gives back what was used twice.
   */
  it("a correction issued at the cloud is trimmed too", async () => {
    let ahmed = "";
    let r0 = "";
    let inv1 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      r0 = await pay(app, t, ahmed, 10500);
      inv1 = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    const res = await call(C, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong prices", money: "reissue" });
    expect(res.status).toBe(200);
    const draft = res.body.correctedId as string;
    await useCredit(C, token, r0, inv3, 10500);
    expect((await call(C, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    await useCredit(B, token, r0, inv2, 10500);
    g.syncB();
    g.syncA();
    g.syncB();

    const number = numberOf(C, draft);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ status: "issued", paid_fils: 0 });
      expect(owed(app, draft)).toBe(10500);
      expect(owed(app, inv2)).toBe(0);
      expect(owed(app, inv3)).toBe(0);
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 10500, creditFils: 0 });
    }
    // Issued at the cloud itself: the issue is the cloud's (for no PC).
    expect(issues(C, "held_credit_short").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} couldn't take AED 105.00 of held credit: it was used on another PC. ${number} still owes AED 105.00.`, null],
    ]);
  }, T);

  /**
   * The corrected invoice charges more than it held and was also paid in cash on P1: what is taken back is the held credit
   * it settled, not the cash payment.
   */
  for (const p2First of [true, false]) it(`a cash payment on the corrected invoice stays (${p2First ? "P2" : "P1"} syncs first)`, async () => {
    let ahmed = "";
    let r0 = "";
    let r1 = "";
    let inv1 = "";
    let inv2 = "";
    let inv3 = "";
    const g = await garage(async (app, t) => {
      ahmed = await customer(app, t, "Ahmed");
      r0 = await pay(app, t, ahmed, 10500);
      inv1 = await invoice(app, t, ahmed);
      r1 = await pay(app, t, ahmed, 10500);
      inv2 = await invoice(app, t, ahmed);
      inv3 = await invoice(app, t, ahmed);
    });
    const { A, B, C, token } = g;
    const draft = (await call(A, "POST", `/api/documents/${inv1}/cancel`, token, { remark: "Wrong prices", money: "reissue" })).body.correctedId as string;
    expect((await call(A, "PUT", `/api/documents/${draft}/lines`, token, { lines: [{ ...LABOUR, qty: 2 }] })).status).toBe(200);
    await useCredit(A, token, r0, inv3, 10500);
    await useCredit(B, token, r0, inv2, 10500);
    if (p2First) g.syncB();
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    const cash = await call(A, "POST", "/api/receipts", token, { customerId: ahmed, amountFils: 10500, method: "cash", allocations: [{ documentId: draft, amountFils: 10500 }] });
    expect(cash.status).toBe(200);
    const r2 = cash.body.receipt.id as string;
    expect(owed(A, draft)).toBe(0);
    g.syncA();
    g.syncB();
    g.syncA();

    const number = numberOf(C, draft);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ status: "part_paid", gross_fils: 21000, paid_fils: 10500 });
      expect(onInvoice(app, r2, draft)).toBe(10500);
      expect(onInvoice(app, r1, draft)).toBe(0);
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 10500, creditFils: 0 });
    }
    expect(issues(C, "held_credit_short").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} couldn't take AED 105.00 of held credit: it was used on another PC. ${number} still owes AED 105.00.`, "P1"],
    ]);
  }, T);
});

describe("a corrected draft cancelled on one PC and issued on another", () => {
  /**
   * Both PCs know the corrected draft holding the 10500 Ahmed paid. P2 cancels it (the held money becomes his credit)
   * and refunds that credit in cash; P1 issues it (paid from the held money). The issue stands, so the money was used
   * twice: the corrected invoice gives it back and owes it, in either arrival order.
   */
  for (const p2First of [true, false]) it(`the corrected invoice owes the money refunded elsewhere (${p2First ? "P2" : "P1"} syncs first)`, async () => {
    let ahmed = "";
    let draft = "";
    const g = await garage(async (app, t) => {
      expect((await call(app, "PUT", "/api/settings/books", t, { startDate: today() })).status).toBe(200);
      ahmed = await customer(app, t, "Ahmed");
      const inv = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
      const res = await call(app, "POST", `/api/documents/${inv}/cancel`, t, { remark: "Wrong prices", money: "reissue" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      draft = res.body.correctedId as string;
    });
    const { A, B, C, token } = g;
    expect(money(A, draft).held_fils).toBe(10500);
    const cancelled = await call(B, "POST", `/api/documents/${draft}/cancel`, token, { remark: "Customer left" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    await pay(B, token, ahmed, -10500);
    expect((await call(A, "POST", `/api/documents/${draft}/issue`, token, {})).status).toBe(200);
    expect(owed(A, draft)).toBe(0);
    g.settle(!p2First);

    const number = numberOf(C, draft);
    for (const app of [A, B, C]) {
      expect(money(app, draft)).toMatchObject({ status: "issued", paid_fils: 0, held_fils: 0 });
      expect(owed(app, draft)).toBe(10500);
      // Paid 10500 and refunded it; the corrected invoice stands: owes 10500, no credit, nothing short.
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: 10500, creditFils: 0 });
      expect(creditShortFils(app.db, ahmed)).toBe(0);
      expect(heldCreditFils(app.db, ahmed)).toBe(0);
    }
    expect(issues(C, "held_credit_short").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} couldn't take AED 105.00 of held credit: it was used on another PC. ${number} still owes AED 105.00.`, "P1"],
    ]);
    expect(issues(C, "cancel_dropped").map((i) => [i.row_id, i.message, i.for_device])).toEqual([
      [draft, `${number} was issued on another PC, so it wasn't cancelled. The AED 105.00 held for it is back on the invoice.`, "P2"],
    ]);
    expect(issues(C, "apply_failed")).toEqual([]);
    // The books agree: receivables hold what Ahmed owes; the cash came in and went out.
    const sum = (account: string) => C.db.get<{ dr: number; cr: number }>(
      "SELECT COALESCE(SUM(debit_fils), 0) AS dr, COALESCE(SUM(credit_fils), 0) AS cr FROM journal_lines WHERE account_id = ?", [account],
    )!;
    const ar = sum(ACC.receivables.id);
    expect(ar.dr - ar.cr).toBe(10500);
    expect(sum(ACC.cash.id)).toEqual({ dr: 10500, cr: 10500 });
    // Syncing again changes nothing more.
    const count = C.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM receipt_allocations")!.n;
    g.settle(!p2First);
    expect(C.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM receipt_allocations")!.n).toBe(count);
    expect(issues(C, "held_credit_short")).toHaveLength(1);
  }, T);
});

describe("a paid invoice cancelled on two PCs", () => {
  /** Ahmed paid 10500 cash for an issued invoice; the books start today. */
  async function paidInvoice(fromJob = false) {
    let ahmed = "";
    let inv = "";
    let jobId = "";
    const g = await garage(async (app, t) => {
      expect((await call(app, "PUT", "/api/settings/books", t, { startDate: today() })).status).toBe(200);
      ahmed = await customer(app, t, "Ahmed");
      if (fromJob) {
        jobId = (await call(app, "POST", "/api/documents", t, { type: "jobcard", customerId: ahmed, lines: [LABOUR] })).body.document.id;
        await approveJob(app, t, jobId);
        inv = (await call(app, "POST", `/api/documents/${jobId}/convert`, t)).body.document.id;
        expect((await call(app, "POST", `/api/documents/${inv}/issue`, t, {})).status).toBe(200);
      } else inv = await invoice(app, t, ahmed);
      await pay(app, t, ahmed, 10500);
    });
    return { ...g, ahmed, inv, jobId };
  }

  for (const aFirst of [true, false]) it(`both refund it in full in cash: both refunds stand, the owner is told to check the drawer (${aFirst ? "P1" : "P2"} first)`, async () => {
    const g = await paidInvoice();
    const { A, B, C, token, ahmed, inv } = g;
    const refund = { remark: "Customer declined", money: "refund", refund: { amountFils: 10500, method: "cash", date: today() } };
    const atA = await call(A, "POST", `/api/documents/${inv}/cancel`, token, refund);
    await new Promise((r) => setTimeout(r, 5));
    const atB = await call(B, "POST", `/api/documents/${inv}/cancel`, token, refund);
    expect([atA.status, atB.status]).toEqual([200, 200]);
    g.settle(aFirst);

    const loser = aFirst ? atB : atA;
    const loserCn = loser.body.document.cancelledBy.creditNote as string;
    const loserRefund = C.db.get<{ number: string }>("SELECT number FROM receipts WHERE id = ?", [loser.body.refundId])!.number;
    const number = numberOf(C, inv);
    expect(issues(C, "cancel_dropped").map((i) => [i.message, i.for_device])).toEqual([[
      `${number} was already cancelled on another PC, so it wasn't cancelled again. ${loserCn} still stands, so Ahmed has been credited twice and ${loserRefund} refunded AED 105.00 — check their balance and the drawer.`,
      aFirst ? "P2" : "P1",
    ]]);
    for (const app of [A, B, C]) {
      expect(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents WHERE type = 'credit_note' AND source_id = ?", [inv])!.n).toBe(2);
      expect(app.db.all("SELECT amount_fils FROM receipts WHERE document_id = ?", [inv])).toEqual([{ amount_fils: -10500 }, { amount_fils: -10500 }]);
      expect(customerBalance(app.db, ahmed).balanceFils).toBe(0);
    }
    // Cash on hand: 10500 received, 21000 paid out.
    const cash = C.db.get<{ dr: number; cr: number }>(
      "SELECT COALESCE(SUM(debit_fils), 0) AS dr, COALESCE(SUM(credit_fils), 0) AS cr FROM journal_lines WHERE account_id = ?", [ACC.cash.id],
    )!;
    expect(cash).toEqual({ dr: 10500, cr: 21000 });
    expect(issues(C, "apply_failed")).toEqual([]);
  }, T);

  for (const aFirst of [true, false]) it(`both re-issue it: both corrected drafts stay, the dropped one's still holds its money (${aFirst ? "P1" : "P2"} first)`, async () => {
    const g = await paidInvoice(true);
    const { A, B, C, token, ahmed, inv, jobId } = g;
    const atA = await call(A, "POST", `/api/documents/${inv}/cancel`, token, { remark: "Wrong prices", money: "reissue" });
    await new Promise((r) => setTimeout(r, 5));
    const atB = await call(B, "POST", `/api/documents/${inv}/cancel`, token, { remark: "Wrong prices", money: "reissue" });
    expect([atA.status, atB.status]).toEqual([200, 200]);
    g.settle(aFirst);

    const [winner, loser, loserCode] = aFirst ? [atA, atB, "P2"] : [atB, atA, "P1"];
    const loserCn = loser.body.document.cancelledBy.creditNote as string;
    const loserDraft = numberOf(C, loser.body.correctedId);
    expect(loserDraft).toMatch(/^INV-/);
    const number = numberOf(C, inv);
    expect(issues(C, "cancel_dropped").map((i) => [i.message, i.for_device])).toEqual([[
      `${number} was already cancelled on another PC, so it wasn't cancelled again. ${loserCn} still stands, so Ahmed has been credited twice; corrected draft ${loserDraft} was also made — check their balance and the drawer.`,
      loserCode,
    ]]);
    // The later draft can't be the job card's invoice too: it is kept, unlinked (as a document converted in two places).
    expect(issues(C, "unique_rename").map((i) => [i.row_id, i.for_device])).toEqual([[loser.body.correctedId, loserCode]]);
    for (const app of [A, B, C]) {
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [winner.body.correctedId])).toEqual({ source_id: jobId });
      expect(app.db.get("SELECT source_id FROM documents WHERE id = ?", [loser.body.correctedId])).toEqual({ source_id: null });
      // Both drafts hold the 10500 paid: both credit notes stand, so Ahmed has 21000 of credit, all of it held.
      expect(money(app, winner.body.correctedId).held_fils).toBe(10500);
      expect(money(app, loser.body.correctedId).held_fils).toBe(10500);
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: -21000, creditFils: 21000 });
      expect(heldCreditFils(app.db, ahmed)).toBe(21000);
    }
    // The dropped place's draft isn't lost money: issued, it is paid from what it holds.
    const loserApp = aFirst ? B : A;
    expect((await call(loserApp, "POST", `/api/documents/${loser.body.correctedId}/issue`, token, {})).status).toBe(200);
    g.settle(aFirst);
    for (const app of [A, B, C]) {
      expect(money(app, loser.body.correctedId)).toMatchObject({ status: "paid", paid_fils: 10500, held_fils: 0 });
      expect(customerBalance(app.db, ahmed)).toMatchObject({ balanceFils: -10500, creditFils: 10500 });
      expect(heldCreditFils(app.db, ahmed)).toBe(10500);
    }
    expect(issues(C, "held_credit_short")).toEqual([]);
    expect(issues(C, "apply_failed")).toEqual([]);
  }, T);
});
