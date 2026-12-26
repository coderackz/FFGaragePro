import { describe, expect, it } from "vitest";
import { dubaiDate, SYSTEM_ACCOUNTS } from "@ffgp/shared";
import { postPending } from "../src/books/pending";
import { addUser, call, createPart, makeApp, setUp } from "./helpers";

const dayOffset = (days: number) => dubaiDate(new Date(Date.now() + days * 86_400_000).toISOString());
const today = () => dayOffset(0);
const line = (partId: string, qty: number, unitPriceFils = 5000) => ({ kind: "part", partId, description: "Oil filter", qty, unitPriceFils, discountPct: 0 });
const RECEIVABLES = SYSTEM_ACCOUNTS.receivables.id;

/** Gulf Fleet (A) paid 10500 for an invoice made out to them by mistake; Desert Motors (B) is who it should have been. */
async function world(postsBooks = true) {
  const app = await makeApp(undefined, { postsBooks });
  const owner = await setUp(app);
  expect((await call(app, "PUT", "/api/settings/books", owner, { startDate: dayOffset(-10) })).status).toBe(200);
  const a = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Gulf Fleet LLC", creditAllowed: true })).body.customer;
  const b = (await call(app, "POST", "/api/customers", owner, { kind: "company", name: "Desert Motors LLC", creditAllowed: true })).body.customer;
  const cash = (await call(app, "POST", "/api/customers", owner, { name: "Cash", walkIn: true })).body.customer;
  const filter = await createPart(app, owner, { partNo: "OF-1", name: "Oil filter" }, { qty: 10, unitCostFils: 2000 });
  const get = async (id: string) => (await call(app, "GET", `/api/documents/${id}`, owner)).body.document;
  const issue = (id: string, body: Record<string, unknown> = {}) => call(app, "POST", `/api/documents/${id}/issue`, owner, body);
  const balance = async (id: string) => (await call(app, "GET", `/api/customers/${id}`, owner)).body.customer;
  const statement = async (id: string, to = today()) => (await call(app, "GET", `/api/customers/${id}/statement?from=${dayOffset(-5)}&to=${to}`, owner)).body.statement;
  /** An invoice for A, paid in full, cancelled and re-issued: the corrected draft, moved to `to`. */
  const movedDraft = async (to = b.id, lines = [line(filter.id, 2)]) => {
    const d = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: a.id, lines })).body.document;
    const inv = (await issue(d.id)).body.document;
    expect((await call(app, "POST", "/api/receipts", owner, { customerId: a.id, amountFils: inv.totals.grossFils, method: "cash" })).status).toBe(200);
    const res = await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "Wrong customer", money: "reissue" });
    expect(res.status).toBe(200);
    const moved = await call(app, "PATCH", `/api/documents/${res.body.correctedId}`, owner, { customerId: to });
    expect(moved.status).toBe(200);
    return { inv, draft: moved.body.document };
  };
  const receivablesBy = () => {
    postPending(app.db);
    return Object.fromEntries(app.db.all<{ customer_id: string; v: number }>(
      "SELECT customer_id, SUM(debit_fils - credit_fils) AS v FROM journal_lines WHERE account_id = ? GROUP BY customer_id", [RECEIVABLES],
    ).map((r) => [r.customer_id, r.v]));
  };
  const trialBalance = () => app.db.get<{ d: number }>("SELECT SUM(debit_fils) - SUM(credit_fils) AS d FROM journal_lines")!.d;
  return { app, owner, a, b, cash, filter, get, issue, balance, statement, movedDraft, receivablesBy, trialBalance };
}

describe("credit moved to another customer on a corrected draft", () => {
  it("changing a corrected draft's customer: the draft is the new customer's, still correcting the old invoice", async () => {
    const w = await world();
    const { inv, draft } = await w.movedDraft();
    expect(draft.customer.id).toBe(w.b.id);
    expect(draft.reissueOf).toEqual({ id: inv.id, number: inv.number, customerId: w.a.id, customerName: "Gulf Fleet LLC" });
    expect(draft.heldFils).toBe(10500);
    // The money stays held for A until the draft is issued.
    expect([(await w.balance(w.a.id)).heldCreditFils, (await w.balance(w.a.id)).availableCreditFils]).toEqual([10500, 0]);
    expect((await w.balance(w.b.id)).creditFils).toBe(0);
    // Only a corrected draft can change customer.
    const plain = (await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.a.id, lines: [line(w.filter.id, 1)] })).body.document;
    const refused = await call(w.app, "PATCH", `/api/documents/${plain.id}`, w.owner, { customerId: w.b.id });
    expect([refused.status, refused.body.error]).toEqual([400, "Only a corrected invoice's customer can be changed"]);
  });

  it("issue moves the held credit to the new customer and pays the invoice", async () => {
    const w = await world();
    const { inv, draft } = await w.movedDraft();
    const res = await w.issue(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.warning).toBe("AED 105.00 of credit moved from Gulf Fleet LLC to Desert Motors LLC");
    expect(res.body.document).toMatchObject({ status: "paid", heldFils: 0, paidFils: 10500 });
    const ca = await w.balance(w.a.id);
    expect([ca.balanceFils, ca.creditFils, ca.availableCreditFils, ca.heldCreditFils]).toEqual([0, 0, 0, 0]);
    const cb = await w.balance(w.b.id);
    expect([cb.balanceFils, cb.creditFils, cb.availableCreditFils]).toEqual([0, 0, 0]);
    const t = w.app.db.get<{ from_customer_id: string; to_customer_id: string; amount_fils: number; document_id: string }>("SELECT * FROM credit_transfers")!;
    expect(t).toEqual(expect.objectContaining({ from_customer_id: w.a.id, to_customer_id: w.b.id, amount_fils: 10500, document_id: draft.id }));

    // Statements: B is credited with A's money; A's credit goes out.
    const sb = await w.statement(w.b.id);
    expect(sb.rows.map((r: { kind: string; description: string; debitFils: number; creditFils: number }) => [r.kind, r.description, r.debitFils, r.creditFils])).toEqual([
      ["invoice", expect.stringMatching(/^Tax invoice/), 10500, 0],
      ["transfer", "Credit from Gulf Fleet LLC", 0, 10500],
    ]);
    expect(sb.rows[1]).toMatchObject({ date: today(), number: draft.number, balanceFils: 0 });
    expect([sb.closingFils, sb.creditFils]).toEqual([0, 0]);
    const sa = await w.statement(w.a.id);
    expect(sa.rows.filter((r: { kind: string }) => r.kind === "transfer")).toEqual([
      expect.objectContaining({ description: "Credit moved to Desert Motors LLC", number: draft.number, debitFils: 10500, creditFils: 0, date: today() }),
    ]);
    expect([sa.closingFils, sa.creditFils]).toEqual([0, 0]);
    // Aging: nobody owes and nobody is in credit.
    const aging = (await call(w.app, "GET", "/api/reports/aging", w.owner)).body;
    expect(aging.customers.filter((c: { id: string }) => c.id === w.a.id || c.id === w.b.id)).toEqual([]);

    // The journal: Dr 1100 (A) / Cr 1100 (B).
    postPending(w.app.db);
    const e = w.app.db.get<{ id: string; narration: string; post_key: string; date: string }>("SELECT * FROM journal_entries WHERE source_type = 'credit_transfer'")!;
    expect(e).toMatchObject({ narration: `Credit moved from Gulf Fleet LLC to Desert Motors LLC (${draft.number})`, date: today() });
    expect(e.post_key).toMatch(/^credit_transfer:/);
    expect(w.app.db.all("SELECT account_id, debit_fils, credit_fils, customer_id FROM journal_lines WHERE entry_id = ? ORDER BY position", [e.id])).toEqual([
      { account_id: RECEIVABLES, debit_fils: 10500, credit_fils: 0, customer_id: w.a.id },
      { account_id: RECEIVABLES, debit_fils: 0, credit_fils: 10500, customer_id: w.b.id },
    ]);
    expect(w.receivablesBy()).toMatchObject({ [w.a.id]: 0, [w.b.id]: 0 });
    expect(w.trialBalance()).toBe(0);

    // The activity log names both customers.
    const log = w.app.db.get<{ after: string }>("SELECT after FROM audit_log WHERE action = 'credit.transfer'")!;
    expect(JSON.parse(log.after)).toEqual({ document: draft.number, reissueOf: inv.number, from: "Gulf Fleet LLC", to: "Desert Motors LLC", amountFils: 10500 });
  });

  it("books posted later: trial balance balances and each customer's receivable is 0", async () => {
    const w = await world(false);
    const { draft } = await w.movedDraft();
    expect((await w.issue(draft.id)).status).toBe(200);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'credit_transfer'")!.n).toBe(0);
    const by = w.receivablesBy();
    expect([by[w.a.id], by[w.b.id]]).toEqual([0, 0]);
    expect(w.trialBalance()).toBe(0);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM journal_entries WHERE source_type = 'credit_transfer'")!.n).toBe(1);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM book_failures")!.n).toBe(0);
  });

  it("smaller corrected invoice for the new customer: the difference is refunded by the new customer", async () => {
    const w = await world();
    const { inv, draft } = await w.movedDraft();
    await call(w.app, "PUT", `/api/documents/${draft.id}/lines`, w.owner, { lines: [line(w.filter.id, 2, 4000)] });
    const res = await w.issue(draft.id, { difference: "refund", refund: { amountFils: 2100, method: "cash", date: today() } });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "paid", paidFils: 8400, heldFils: 0 });
    expect(w.app.db.get<{ amount_fils: number }>("SELECT amount_fils FROM credit_transfers")!.amount_fils).toBe(10500);
    const r = w.app.db.get<{ customer_id: string; amount_fils: number; document_id: string; reason: string }>("SELECT * FROM receipts WHERE amount_fils < 0")!;
    expect(r).toEqual(expect.objectContaining({ customer_id: w.b.id, amount_fils: -2100, document_id: draft.id, reason: `Difference on re-issue of ${inv.number}` }));
    for (const id of [w.a.id, w.b.id]) expect([(await w.balance(id)).balanceFils, (await w.balance(id)).creditFils]).toEqual([0, 0]);
    expect(w.receivablesBy()).toMatchObject({ [w.a.id]: 0, [w.b.id]: 0 });
    expect(w.trialBalance()).toBe(0);
  });

  it("smaller corrected invoice: the difference kept is the new customer's credit; a walk-in new customer must refund it", async () => {
    const w = await world();
    const { draft } = await w.movedDraft();
    await call(w.app, "PUT", `/api/documents/${draft.id}/lines`, w.owner, { lines: [line(w.filter.id, 2, 4000)] });
    expect((await w.issue(draft.id, { difference: "credit" })).status).toBe(200);
    expect([(await w.balance(w.a.id)).balanceFils, (await w.balance(w.a.id)).creditFils]).toEqual([0, 0]);
    const cb = await w.balance(w.b.id);
    expect([cb.balanceFils, cb.creditFils, cb.availableCreditFils]).toEqual([-2100, 2100, 2100]);

    const toCash = await w.movedDraft(w.cash.id);
    await call(w.app, "PUT", `/api/documents/${toCash.draft.id}/lines`, w.owner, { lines: [line(w.filter.id, 2, 4000)] });
    const refused = await w.issue(toCash.draft.id, { difference: "credit" });
    expect([refused.status, refused.body.error]).toEqual([400, "A walk-in customer can't be left with credit: refund the AED 21.00"]);
  });

  it("a corrected invoice dated earlier: the new customer owes it until the day the credit moved", async () => {
    const w = await world();
    const { draft } = await w.movedDraft();
    expect((await call(w.app, "PATCH", `/api/documents/${draft.id}`, w.owner, { docDate: dayOffset(-1) })).status).toBe(200);
    expect((await w.issue(draft.id)).status).toBe(200);
    const before = await w.statement(w.b.id, dayOffset(-1));
    expect(before.closingFils).toBe(10500);
    expect(Object.values(before.aging as Record<string, number>).reduce((s, v) => s + v, 0) - before.creditFils).toBe(10500);
    const now = await w.statement(w.b.id);
    expect([now.closingFils, now.creditFils]).toEqual([0, 0]);
  });

  it("the new customer's corrected invoice cancelled and re-issued again is paid from the moved money", async () => {
    const w = await world();
    const { draft } = await w.movedDraft();
    const first = (await w.issue(draft.id)).body.document;
    const res = await call(w.app, "POST", `/api/documents/${first.id}/cancel`, w.owner, { remark: "Wrong prices", money: "reissue" });
    expect(res.status).toBe(200);
    expect((await w.balance(w.b.id)).heldCreditFils).toBe(10500);
    const again = await w.issue(res.body.correctedId);
    expect(again.status).toBe(200);
    expect(again.body.warning).toBeUndefined();
    expect(again.body.document).toMatchObject({ status: "paid", paidFils: 10500, heldFils: 0 });
    for (const id of [w.a.id, w.b.id]) expect([(await w.balance(id)).balanceFils, (await w.balance(id)).creditFils]).toEqual([0, 0]);
    expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM credit_transfers")!.n).toBe(1);
    expect(w.trialBalance()).toBe(0);
  });

  it("the held money doesn't count against the new customer's credit limit", async () => {
    const w = await world();
    expect((await call(w.app, "PATCH", `/api/customers/${w.b.id}`, w.owner, { creditLimitFils: 5000 })).status).toBe(200);
    const { draft } = await w.movedDraft();
    const res = await w.issue(draft.id);
    expect(res.status).toBe(200);
    expect(res.body.warning).toBe("AED 105.00 of credit moved from Gulf Fleet LLC to Desert Motors LLC");
  });
  describe("credit moved in can be used on the new customer's invoices", () => {
    /** The receipts the account card's Use credit takes credit from (the customer's own, and those of whoever moved credit to them). */
    const usable = async (w: Awaited<ReturnType<typeof world>>, customerId: string) =>
      ((await call(w.app, "GET", `/api/receipts?creditFor=${customerId}`, w.owner)).body.receipts as { id: string; customerId: string; unallocatedFils: number }[])
        .filter((r) => r.unallocatedFils > 0);
    const allocate = (w: Awaited<ReturnType<typeof world>>, receiptId: string, documentId: string, amountFils: number) =>
      call(w.app, "POST", `/api/receipts/${receiptId}/allocations`, w.owner, { allocations: [{ documentId, amountFils }] });

    it("a moved payment undone on the new customer's invoice can be put back", async () => {
      const w = await world();
      const { draft } = await w.movedDraft();
      const inv = (await w.issue(draft.id)).body.document;
      const rcpt = w.app.db.get<{ id: string }>("SELECT id FROM receipts WHERE customer_id = ?", [w.a.id])!.id;
      // Undo on the invoice's payment row: taken back off, it's B's credit.
      expect((await allocate(w, rcpt, inv.id, -10500)).status).toBe(200);
      expect((await w.get(inv.id))).toMatchObject({ status: "issued", paidFils: 0 });
      expect([(await w.balance(w.b.id)).creditFils, (await w.balance(w.b.id)).availableCreditFils, (await w.balance(w.a.id)).creditFils]).toEqual([10500, 10500, 0]);
      // A's own credit is 0: A can't use that leftover on A's invoices.
      const aInv = (await w.issue((await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.a.id, lines: [line(w.filter.id, 1)] })).body.document.id)).body.document;
      const refusedA = await allocate(w, rcpt, aInv.id, 5250);
      expect([refusedA.status, refusedA.body.error]).toEqual([400, "Only AED 0.00 of the customer's credit is left"]);
      // Use credit for B finds A's receipt and puts it back.
      expect((await usable(w, w.b.id)).map((r) => [r.id, r.unallocatedFils])).toEqual([[rcpt, 10500]]);
      expect((await allocate(w, rcpt, inv.id, 10500)).status).toBe(200);
      expect((await w.get(inv.id))).toMatchObject({ status: "paid", paidFils: 10500 });
      for (const id of [w.a.id, w.b.id]) expect([(await w.balance(id)).balanceFils, (await w.balance(id)).creditFils]).toEqual(id === w.a.id ? [5250, 0] : [0, 0]);
    });

    it("the difference kept as the new customer's credit pays their next invoice, never more than their credit", async () => {
      const w = await world();
      const { draft } = await w.movedDraft();
      await call(w.app, "PUT", `/api/documents/${draft.id}/lines`, w.owner, { lines: [line(w.filter.id, 2, 4000)] });
      expect((await w.issue(draft.id, { difference: "credit" })).status).toBe(200);
      // A pays 5000 more, kept as A's own credit.
      expect((await call(w.app, "POST", "/api/receipts", w.owner, { customerId: w.a.id, amountFils: 5000, method: "cash" })).status).toBe(200);
      const next = (await w.issue((await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.b.id, lines: [line(w.filter.id, 1)] })).body.document.id)).body.document;
      const from = await usable(w, w.b.id);
      expect(from.map((r) => [r.customerId, r.unallocatedFils]).sort()).toEqual([[w.a.id, 2100], [w.a.id, 5000]].sort());
      // B has only 2100 of credit, whichever of A's receipts it comes from.
      const second = from.find((r) => r.unallocatedFils === 5000)!;
      const over = await allocate(w, second.id, next.id, 2101);
      expect([over.status, over.body.error]).toEqual([400, "Only AED 21.00 of Desert Motors LLC's credit is left"]);
      const first = from.find((r) => r.unallocatedFils === 2100)!;
      expect((await allocate(w, first.id, next.id, 2100)).status).toBe(200);
      expect((await w.get(next.id))).toMatchObject({ status: "part_paid", paidFils: 2100 });
      const cb = await w.balance(w.b.id);
      expect([cb.balanceFils, cb.creditFils]).toEqual([3150, 0]);
      expect([(await w.balance(w.a.id)).creditFils, (await w.balance(w.a.id)).availableCreditFils]).toEqual([5000, 5000]);
      // A customer nobody moved credit to still can't be paid from A's receipt.
      const other = (await call(w.app, "POST", "/api/customers", w.owner, { kind: "company", name: "Other LLC", creditAllowed: true })).body.customer;
      const otherInv = (await w.issue((await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: other.id, lines: [line(w.filter.id, 1)] })).body.document.id)).body.document;
      const refused = await allocate(w, second.id, otherInv.id, 100);
      expect([refused.status, refused.body.error]).toEqual([400, `${otherInv.number} is another customer's invoice`]);
      expect(w.receivablesBy()).toMatchObject({ [w.a.id]: -5000, [w.b.id]: 3150 });
      expect(w.trialBalance()).toBe(0);
    });

    it("B's corrected invoice cancelled keeping the credit: B can use it", async () => {
      const w = await world();
      const { draft } = await w.movedDraft();
      const inv = (await w.issue(draft.id)).body.document;
      expect((await call(w.app, "POST", `/api/documents/${inv.id}/cancel`, w.owner, { remark: "Not needed", money: "credit" })).status).toBe(200);
      expect((await w.balance(w.b.id)).availableCreditFils).toBe(10500);
      const next = (await w.issue((await call(w.app, "POST", "/api/documents", w.owner, { type: "invoice", customerId: w.b.id, lines: [line(w.filter.id, 1)] })).body.document.id)).body.document;
      const [r] = await usable(w, w.b.id);
      expect((await allocate(w, r!.id, next.id, 5250)).status).toBe(200);
      expect((await w.get(next.id)).status).toBe("paid");
      expect((await w.balance(w.b.id)).creditFils).toBe(5250);
    });
  });
});

describe("moving credit needs the Move credit right", () => {
  const OWNER = { username: "owner", password: "owner-pass-1" };
  const auditOf = (w: Awaited<ReturnType<typeof world>>, draftId: string) =>
    JSON.parse(w.app.db.get<{ after: string }>("SELECT after FROM audit_log WHERE action = 'credit.transfer' AND entity_id = ?", [draftId])!.after) as Record<string, unknown>;
  const issueAs = (w: Awaited<ReturnType<typeof world>>, token: string, id: string, body: Record<string, unknown> = {}) =>
    call(w.app, "POST", `/api/documents/${id}/issue`, token, body);
  const untouched = async (w: Awaited<ReturnType<typeof world>>, draftId: string) => {
    expect(await w.get(draftId)).toMatchObject({ status: "draft", heldFils: 10500 });
    expect(w.app.db.get("SELECT COUNT(*) AS n FROM credit_transfers")).toEqual({ n: 0 });
  };

  it("an advisor's issue that moves credit is refused, and nothing is issued", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    const { draft } = await w.movedDraft();
    const res = await issueAs(w, advisor, draft.id);
    expect([res.status, res.body.code, res.body.error]).toEqual([403, "credit_move_approval", "Moving AED 105.00 of credit from Gulf Fleet LLC to Desert Motors LLC needs someone allowed to move credit"]);
    await untouched(w, draft.id);
  });

  it("an Admin / Accountant approves on the spot", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    await addUser(w.app, w.owner, "accountant");
    const { draft } = await w.movedDraft();
    const res = await issueAs(w, advisor, draft.id, { approval: { username: "accountant", password: "accountant-pass-1" } });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "paid", paidFils: 10500 });
    expect(w.app.db.get("SELECT COUNT(*) AS n FROM credit_transfers")).toEqual({ n: 1 });
    expect(auditOf(w, draft.id).approvedBy).toBe("accountant user");
  });

  it("an approver without the right is refused", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    await addUser(w.app, w.owner, "advisor", "advisor2");
    const { draft } = await w.movedDraft();
    const res = await issueAs(w, advisor, draft.id, { approval: { username: "advisor2", password: "advisor-pass-1" } });
    expect([res.status, res.body.code, res.body.error]).toEqual([403, "not_allowed_approval", "advisor user isn't allowed to move credit"]);
    await untouched(w, draft.id);
  });

  it("a wrong password is refused", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    const { draft } = await w.movedDraft();
    const res = await issueAs(w, advisor, draft.id, { approval: { username: "owner", password: "not-it" } });
    expect([res.status, res.body.code]).toEqual([403, "credit_move_approval"]);
    await untouched(w, draft.id);
  });

  it("an accountant issuing it needs no approval", async () => {
    const w = await world();
    const accountant = await addUser(w.app, w.owner, "accountant");
    const { draft } = await w.movedDraft();
    const res = await issueAs(w, accountant, draft.id);
    expect(res.status).toBe(200);
    expect(auditOf(w, draft.id)).not.toHaveProperty("approvedBy");
  });

  it("nothing to move, nothing to approve", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    // Gulf Fleet owed an old 10500, so the money released by the cancel pays that: nothing is held for the draft.
    expect((await call(w.app, "PATCH", `/api/customers/${w.a.id}`, w.owner, { openingBalanceFils: 10500 })).status).toBe(200);
    const { draft } = await w.movedDraft();
    expect(draft.heldFils).toBe(0);
    const res = await issueAs(w, advisor, draft.id);
    expect(res.status).toBe(200);
    expect(w.app.db.get("SELECT COUNT(*) AS n FROM credit_transfers")).toEqual({ n: 0 });
  });

  it("over the credit limit as well: the approver needs both rights", async () => {
    const w = await world();
    const advisor = await addUser(w.app, w.owner, "advisor");
    await addUser(w.app, w.owner, "accountant");
    expect((await call(w.app, "PUT", "/api/settings/credit", w.owner, { overLimit: "approve" })).status).toBe(200);
    const c = (await call(w.app, "POST", "/api/customers", w.owner, { kind: "company", name: "Sand Cars LLC", creditAllowed: true, creditLimitFils: 10000, openingBalanceFils: 15000 })).body.customer;
    const { draft } = await w.movedDraft(c.id);
    // The accountant may move credit but not approve going over a credit limit.
    const refused = await issueAs(w, advisor, draft.id, { approval: { username: "accountant", password: "accountant-pass-1" } });
    expect([refused.status, refused.body.code, refused.body.error]).toEqual([403, "not_allowed_approval",
      "accountant user isn't allowed to approve going over the credit limit (Over the credit limit by AED 50.00)"]);
    await untouched(w, draft.id);
    const ok = await issueAs(w, advisor, draft.id, { approval: OWNER });
    expect(ok.status).toBe(200);
    expect(auditOf(w, draft.id).approvedBy).toBe("Owner One");
  });
});
