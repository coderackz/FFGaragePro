import type { FastifyInstance } from "fastify";
import { can, coreWriteoffSchema, dubaiDate, supplierReturnSchema, warrantyClaimSchema, warrantyResolveSchema } from "@ffgp/shared";
import { requireAction, requireAnyAction, sessionUser } from "../auth";
import type { Db } from "../db";
import { badRequest, notFound } from "../errors";
import { bulkBills, cloneBill, createBill, deleteBill, getBill, listBills, saveBill, voidBill, type BillQuery } from "../payables/bills";
import { postPending } from "../books/pending";
import { expenseFromLine, importStatement, matchLine, reconcileView, setMapping, unmatchLine } from "../payables/reconcile";
import { payablesAging, supplierBalance, supplierOpenItems, supplierStatement } from "../payables/ledger";
import { allocatePayment, createPayment, deletePayment, getPayment, listPayments, setAllocations, updatePayment, type PaymentQuery } from "../payables/payments";
import {
  bulkExpenses, chequesInHand, chequesIssued, clearCheques, cloneExpense, createExpense, createTransfer, deleteExpense, depositCheques, expensePhoto, getExpense,
  listExpenses, moneyAccounts, updateExpense,
} from "../payables/money";
import { reserveNumber, type NumberSource } from "../numbering";
import { bookDay, coresOwed, createSupplierReturn, listReturns, returnOut, writeOffCores } from "../payables/returns";
import { claimOut, createClaim, listClaims, resolveClaim } from "../payables/warranty";
import { supplierOut } from "./parts";

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const today = () => dubaiDate(new Date().toISOString());

export interface PayablesRouteOptions { posts: boolean; numbers?: NumberSource }

/** Suppliers' money: balances, open items, statements, aging (later tasks add bills, payments, expenses, bank). */
export function payablesRoutes(app: FastifyInstance, db: Db, o: PayablesRouteOptions): void {
  const supplier = (id: string) => {
    const s = db.get<Parameters<typeof supplierOut>[0]>("SELECT * FROM suppliers WHERE id = ?", [id]);
    if (!s) throw notFound("Supplier not found");
    return s;
  };

  app.get<{ Params: { id: string } }>("/api/suppliers/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAnyAction(user, ["purchases.view", "payables.view"]);
    const s = supplierOut(supplier(req.params.id));
    // Balances are for those who look after paying suppliers.
    return { supplier: can(user, "payables.view") ? { ...s, ...supplierBalance(db, s.id) } : s };
  });

  app.get<{ Params: { id: string } }>("/api/suppliers/:id/open-items", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    supplier(req.params.id);
    return { items: supplierOpenItems(db, req.params.id) };
  });

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>("/api/suppliers/:id/statement", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    supplier(req.params.id);
    const to = req.query.to && YMD.test(req.query.to) ? req.query.to : today();
    const from = req.query.from && YMD.test(req.query.from) ? req.query.from : `${to.slice(0, 8)}01`;
    if (from > to) throw badRequest("The start date is after the end date");
    return { from, to, statement: supplierStatement(db, req.params.id, from, to) };
  });

  app.get<{ Querystring: { asOf?: string } }>("/api/reports/payables-aging", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return payablesAging(db, req.query.asOf && YMD.test(req.query.asOf) ? req.query.asOf : today());
  });

  // ── Bills ──
  app.get<{ Querystring: BillQuery }>("/api/bills", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { bills: listBills(db, req.query) };
  });
  app.get<{ Params: { id: string } }>("/api/bills/:id", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    const bill = getBill(db, req.params.id);
    if (!bill) throw notFound("Bill not found");
    return { bill };
  });
  app.post("/api/bills", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { bill: createBill(db, req.body, user.id) };
  });
  app.put<{ Params: { id: string } }>("/api/bills/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { bill: saveBill(db, req.body, user.id, req.params.id) };
  });
  app.post<{ Params: { id: string } }>("/api/bills/:id/clone", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { bill: cloneBill(db, req.params.id, user.id) };
  });
  // Void and delete also need "Delete & void in Books". Cancel is the old name of void.
  for (const path of ["/api/bills/:id/void", "/api/bills/:id/cancel"]) {
    app.post<{ Params: { id: string }; Body: { reason?: string } }>(path, async (req) => {
      const user = sessionUser(db, req);
      requireAction(user, "payables.manage");
      requireAction(user, "books.delete");
      return { bill: voidBill(db, req.params.id, req.body?.reason ?? "", user.id) };
    });
  }
  app.delete<{ Params: { id: string } }>("/api/bills/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    requireAction(user, "books.delete");
    deleteBill(db, req.params.id, user.id);
    return { ok: true };
  });
  app.post("/api/bills/bulk", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    requireAction(user, "books.delete");
    return bulkBills(db, req.body, user.id);
  });

  // ── Returns & claims (Purchases & suppliers) ──
  // Debit notes: parts and cores returned, cores written off (warranty credits come from claims).
  app.get<{ Querystring: { supplierId?: string } }>("/api/supplier-returns", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { supplierReturns: listReturns(db, req.query.supplierId || null, can(user, "costs.view")) };
  });
  app.get<{ Params: { id: string } }>("/api/supplier-returns/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { supplierReturn: returnOut(db, req.params.id, can(user, "costs.view")) };
  });
  app.post("/api/supplier-returns", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = supplierReturnSchema.parse(req.body);
    // A date that would be refused is refused before a number is taken.
    bookDay(db, input.date);
    const reserved = await reserveNumber(o.numbers, "supplier_return");
    const id = db.tx(() => createSupplierReturn(db, input, user, o.numbers, reserved));
    return { supplierReturn: returnOut(db, id, can(user, "costs.view")) };
  });
  app.get<{ Querystring: { supplierId?: string } }>("/api/cores", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { cores: coresOwed(db, req.query.supplierId || null, can(user, "costs.view")) };
  });
  app.post("/api/cores/write-offs", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = coreWriteoffSchema.parse(req.body);
    db.tx(() => writeOffCores(db, input, user));
    return { cores: coresOwed(db, input.supplierId, can(user, "costs.view")) };
  });

  // ── Warranty claims ──
  app.get<{ Querystring: { status?: string; supplierId?: string } }>("/api/warranty-claims", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { warrantyClaims: listClaims(db, { status: req.query.status || null, supplierId: req.query.supplierId || null }, can(user, "costs.view")) };
  });
  app.get<{ Params: { id: string } }>("/api/warranty-claims/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.view");
    return { warrantyClaim: claimOut(db, req.params.id, can(user, "costs.view")) };
  });
  app.post("/api/warranty-claims", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = warrantyClaimSchema.parse(req.body);
    if (input.date && input.date > dubaiDate(new Date().toISOString())) throw badRequest("The claim date can't be in the future");
    const reserved = await reserveNumber(o.numbers, "warranty_claim");
    const id = db.tx(() => createClaim(db, input, user, o.numbers, reserved));
    return { warrantyClaim: claimOut(db, id, can(user, "costs.view")) };
  });
  app.post<{ Params: { id: string } }>("/api/warranty-claims/:id/resolve", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "purchases.manage");
    const input = warrantyResolveSchema.parse(req.body);
    const reserved = input.outcome === "credited" ? await reserveNumber(o.numbers, "supplier_return") : null;
    db.tx(() => resolveClaim(db, req.params.id, input, user, o.numbers, reserved));
    return { warrantyClaim: claimOut(db, req.params.id, can(user, "costs.view")) };
  });

  // ── Paying suppliers ──
  app.get<{ Querystring: PaymentQuery }>("/api/supplier-payments", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { payments: listPayments(db, req.query) };
  });
  app.get<{ Params: { id: string } }>("/api/supplier-payments/:id", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    const payment = getPayment(db, req.params.id);
    if (!payment) throw notFound("Payment not found");
    return { payment };
  });
  app.put<{ Params: { id: string } }>("/api/supplier-payments/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { payment: updatePayment(db, req.params.id, req.body, user.id) };
  });
  app.put<{ Params: { id: string } }>("/api/supplier-payments/:id/allocations", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { payment: setAllocations(db, req.params.id, req.body, user.id) };
  });
  app.delete<{ Params: { id: string } }>("/api/supplier-payments/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    requireAction(user, "books.delete");
    deletePayment(db, req.params.id, user.id);
    return { ok: true };
  });
  app.post("/api/supplier-payments", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { payment: await createPayment(db, req.body, user.id, o.numbers) };
  });
  app.post<{ Params: { id: string } }>("/api/supplier-payments/:id/allocations", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { payment: allocatePayment(db, req.params.id, req.body, user.id) };
  });

  // ── Expenses, transfers, cheques, money accounts ──
  app.get<{ Querystring: { from?: string; to?: string; q?: string } }>("/api/expenses", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { expenses: listExpenses(db, req.query) };
  });
  app.get<{ Params: { id: string } }>("/api/expenses/:id/photo", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { photo: expensePhoto(db, req.params.id) };
  });
  app.post("/api/expenses", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { expense: await createExpense(db, req.body, user.id, o.numbers) };
  });
  app.get<{ Params: { id: string } }>("/api/expenses/:id", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    const expense = getExpense(db, req.params.id);
    if (!expense) throw notFound("Expense not found");
    return { expense };
  });
  app.put<{ Params: { id: string } }>("/api/expenses/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { expense: updateExpense(db, req.params.id, req.body, user.id) };
  });
  app.post<{ Params: { id: string } }>("/api/expenses/:id/clone", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { expense: await cloneExpense(db, req.params.id, user.id, o.numbers) };
  });
  app.delete<{ Params: { id: string } }>("/api/expenses/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    requireAction(user, "books.delete");
    deleteExpense(db, req.params.id, user.id);
    return { ok: true };
  });
  app.post("/api/expenses/bulk", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    requireAction(user, "books.delete");
    return bulkExpenses(db, req.body, user.id);
  });
  app.post("/api/transfers", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { transfer: createTransfer(db, req.body, user.id) };
  });
  app.get("/api/cheques/in-hand", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { cheques: chequesInHand(db) };
  });
  app.post("/api/cheques/deposits", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { deposits: depositCheques(db, req.body, user.id) };
  });
  app.get("/api/cheques/issued", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    return { cheques: chequesIssued(db) };
  });
  app.post("/api/cheques/clearances", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return { clearances: clearCheques(db, req.body, user.id) };
  });
  // Also where salaries, advances, settlements and fixed assets are paid from.
  app.get("/api/money-accounts", async (req) => {
    const user = sessionUser(db, req);
    requireAnyAction(user, ["payables.view", "books.view", "payroll.manage"]);
    if (o.posts) postPending(db);
    // A role that only picks an account to pay from (payroll) gets names, not the bank balances.
    const accounts = moneyAccounts(db);
    return { accounts: can(user, "payables.view") || can(user, "books.view") ? accounts : accounts.map(({ balanceFils: _b, ...rest }) => rest) };
  });

  // ── Bank reconciliation ──
  app.put<{ Params: { id: string } }>("/api/money-accounts/:id/mapping", async (req) => {
    requireAction(sessionUser(db, req), "payables.manage");
    return { mapping: setMapping(db, req.params.id, req.body) };
  });
  app.post<{ Params: { id: string } }>("/api/money-accounts/:id/imports", { bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return importStatement(db, req.params.id, req.body, user.id);
  });
  app.get<{ Params: { id: string }; Querystring: { to?: string } }>("/api/money-accounts/:id/reconcile", async (req) => {
    requireAction(sessionUser(db, req), "payables.view");
    if (o.posts) postPending(db);
    return reconcileView(db, req.params.id, req.query.to && YMD.test(req.query.to) ? req.query.to : undefined);
  });
  app.post<{ Params: { id: string }; Body: { journalLineId?: string } }>("/api/bank-lines/:id/match", async (req) => {
    requireAction(sessionUser(db, req), "payables.manage");
    if (!req.body?.journalLineId) throw badRequest("Choose the entry to match");
    matchLine(db, req.params.id, req.body.journalLineId);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/bank-lines/:id/unmatch", async (req) => {
    requireAction(sessionUser(db, req), "payables.manage");
    unmatchLine(db, req.params.id);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/bank-lines/:id/expense", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "payables.manage");
    return expenseFromLine(db, req.params.id, req.body, user.id, o.posts, o.numbers);
  });
}
