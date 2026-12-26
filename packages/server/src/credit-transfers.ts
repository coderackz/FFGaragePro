import { audit } from "./audit";
import { newId, now, type Db } from "./db";

/**
 * Credit moved from one customer to another: a corrected invoice made out to someone else takes the money the
 * cancelled invoice's customer had paid. Nothing else changes hands: the payment stays the first customer's receipt
 * (its leftover is what pays the new customer's invoice), and this record moves the money between the two accounts
 * (the first: received less transfers out; the second: received plus transfers in). Insert-only.
 */

/**
 * Records `amountFils` of credit moving `from` → `to` for document `documentId`, and logs it with both customers'
 * names (and who approved it, when someone had to). Call inside db.tx. Returns the transfer id.
 */
export function transferCredit(db: Db, from: string, to: string, amountFils: number, documentId: string, userId: string, approvedBy?: string): string {
  if (!Number.isInteger(amountFils) || amountFils <= 0) throw new Error("transferCredit: amount must be whole fils above 0");
  if (from === to) throw new Error("transferCredit: the same customer");
  const id = newId();
  db.run(
    "INSERT INTO credit_transfers (id, from_customer_id, to_customer_id, amount_fils, document_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, from, to, amountFils, documentId, userId, now()],
  );
  const name = (cid: string) => db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [cid])?.name ?? null;
  const doc = db.get<{ number: string; reissue_of: string | null }>("SELECT number, reissue_of FROM documents WHERE id = ?", [documentId]);
  const reissueOf = doc?.reissue_of ? db.get<{ number: string }>("SELECT number FROM documents WHERE id = ?", [doc.reissue_of])?.number ?? null : null;
  audit(db, {
    action: "credit.transfer", entity: "document", entityId: documentId, userId,
    after: { document: doc?.number ?? null, reissueOf, from: name(from), to: name(to), amountFils, ...(approvedBy ? { approvedBy } : {}) },
  });
  return id;
}

/**
 * The customers whose receipts may hold `customerId`'s money: the customer, and everyone whose credit was moved to
 * them (and, in turn, to those). SQL for `customer_id IN (…)`, with the customer id as its one parameter (`param`,
 * `?` by default, or a named one such as `:credit`).
 */
export const creditSources = (param = "?") =>
  `WITH RECURSIVE src(id) AS (SELECT ${param} UNION SELECT t.from_customer_id FROM credit_transfers t JOIN src ON t.to_customer_id = src.id) SELECT id FROM src`;
export const CREDIT_SOURCES = creditSources();

/** Credit was moved from `from` to `to` (directly or through others): `from`'s receipts may pay `to`'s invoices. */
export const creditMovedFrom = (db: Db, from: string, to: string): boolean =>
  from !== to && !!db.get(`SELECT 1 WHERE ? IN (${CREDIT_SOURCES})`, [from, to]);
