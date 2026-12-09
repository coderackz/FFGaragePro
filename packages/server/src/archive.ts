import { audit } from "./audit";
import { customerBalance } from "./ledger";
import { now, type Db } from "./db";
import { conflict } from "./errors";

// Customers and vehicles are archived (hidden from lists and pickers, kept for their history), restored, or deleted when
// they have no history at all. A vehicle moves to another customer by editing it; past documents stay with the old one.

/** Whether this vehicle appears on any document. */
export function vehicleHistory(db: Db, id: string): boolean {
  return !!db.get("SELECT 1 FROM documents WHERE vehicle_id = ? LIMIT 1", [id]);
}

/** Whether this customer has any document, receipt, message or journal line, an opening balance, or a vehicle with history. */
export function customerHistory(db: Db, id: string): boolean {
  const c = db.get<{ opening_balance_fils: number }>("SELECT opening_balance_fils FROM customers WHERE id = ?", [id]);
  if (c && c.opening_balance_fils !== 0) return true;
  for (const table of ["documents", "receipts", "messages", "journal_lines"]) {
    if (db.get(`SELECT 1 FROM ${table} WHERE customer_id = ? LIMIT 1`, [id])) return true;
  }
  return db.all<{ id: string }>("SELECT id FROM vehicles WHERE customer_id = ?", [id]).some((v) => vehicleHistory(db, v.id));
}

/** Numbers of the estimates and job cards still in progress (not cancelled) for a customer or a vehicle. */
export function openWork(db: Db, who: { customerId?: string; vehicleId?: string }): string[] {
  const rows = db.all<{ number: string }>(
    `SELECT number FROM documents
     WHERE cancelled_at IS NULL
       AND ((type = 'estimate' AND status IN ('draft', 'sent', 'approved')) OR (type = 'jobcard' AND status IN ('open', 'approved', 'in_progress', 'qc')))
       AND ((:c IS NOT NULL AND (customer_id = :c OR vehicle_id IN (SELECT id FROM vehicles WHERE customer_id = :c))) OR (:v IS NOT NULL AND vehicle_id = :v))
     ORDER BY number`,
    { c: who.customerId ?? null, v: who.vehicleId ?? null },
  );
  return rows.map((r) => r.number);
}

const refuseOpenWork = (numbers: string[]) => {
  if (numbers.length) throw conflict(`Finish or cancel ${numbers.join(", ")} first`);
};

export function archiveCustomer(db: Db, id: string, userId: string): { balanceFils: number } {
  return db.tx(() => {
    const c = db.get<{ name: string; archived_at: string | null }>("SELECT name, archived_at FROM customers WHERE id = ?", [id])!;
    if (c.archived_at) return { balanceFils: customerBalance(db, id).balanceFils };
    refuseOpenWork(openWork(db, { customerId: id }));
    const t = now();
    db.run("UPDATE customers SET archived_at = ?, updated_at = ? WHERE id = ?", [t, t, id]);
    db.run("UPDATE vehicles SET archived_at = ?, updated_at = ? WHERE customer_id = ? AND archived_at IS NULL", [t, t, id]);
    audit(db, { action: "customer.archive", entity: "customer", entityId: id, userId, after: { name: c.name } });
    return { balanceFils: customerBalance(db, id).balanceFils };
  });
}

/** Brings the customer back; their vehicles stay archived until restored one by one. */
export function restoreCustomer(db: Db, id: string, userId: string): void {
  db.tx(() => {
    const c = db.get<{ name: string; archived_at: string | null }>("SELECT name, archived_at FROM customers WHERE id = ?", [id])!;
    if (!c.archived_at) return;
    db.run("UPDATE customers SET archived_at = NULL, updated_at = ? WHERE id = ?", [now(), id]);
    audit(db, { action: "customer.restore", entity: "customer", entityId: id, userId, after: { name: c.name } });
  });
}

export function deleteCustomer(db: Db, id: string, userId: string): void {
  db.tx(() => {
    const c = db.get<{ name: string }>("SELECT name FROM customers WHERE id = ?", [id])!;
    if (customerHistory(db, id)) throw conflict(`${c.name} has history — archive it instead`);
    for (const v of db.all<{ id: string }>("SELECT id FROM vehicles WHERE customer_id = ?", [id])) {
      db.run("DELETE FROM vehicle_files WHERE vehicle_id = ?", [v.id]);
      db.run("DELETE FROM vehicles WHERE id = ?", [v.id]);
    }
    db.run("DELETE FROM customer_contacts WHERE customer_id = ?", [id]);
    db.run("DELETE FROM customers WHERE id = ?", [id]);
    audit(db, { action: "customer.delete", entity: "customer", entityId: id, userId, before: { name: c.name } });
  });
}

export function archiveVehicle(db: Db, id: string, userId: string): void {
  db.tx(() => {
    const v = db.get<{ plate: string; archived_at: string | null }>("SELECT plate, archived_at FROM vehicles WHERE id = ?", [id])!;
    if (v.archived_at) return;
    refuseOpenWork(openWork(db, { vehicleId: id }));
    const t = now();
    db.run("UPDATE vehicles SET archived_at = ?, updated_at = ? WHERE id = ?", [t, t, id]);
    audit(db, { action: "vehicle.archive", entity: "vehicle", entityId: id, userId, after: { plate: v.plate } });
  });
}

export function restoreVehicle(db: Db, id: string, userId: string): void {
  db.tx(() => {
    const v = db.get<{ plate: string; archived_at: string | null; owner: string; owner_archived: string | null }>(
      "SELECT v.plate, v.archived_at, c.name AS owner, c.archived_at AS owner_archived FROM vehicles v JOIN customers c ON c.id = v.customer_id WHERE v.id = ?", [id],
    )!;
    if (!v.archived_at) return;
    if (v.owner_archived) throw conflict(`Restore ${v.owner} first`);
    db.run("UPDATE vehicles SET archived_at = NULL, updated_at = ? WHERE id = ?", [now(), id]);
    audit(db, { action: "vehicle.restore", entity: "vehicle", entityId: id, userId, after: { plate: v.plate } });
  });
}

export function deleteVehicle(db: Db, id: string, userId: string): void {
  db.tx(() => {
    const v = db.get<{ plate: string }>("SELECT plate FROM vehicles WHERE id = ?", [id])!;
    if (vehicleHistory(db, id)) throw conflict(`${v.plate} has history — archive it instead`);
    db.run("DELETE FROM vehicle_files WHERE vehicle_id = ?", [id]);
    db.run("DELETE FROM vehicles WHERE id = ?", [id]);
    audit(db, { action: "vehicle.delete", entity: "vehicle", entityId: id, userId, before: { plate: v.plate } });
  });
}

/** Refuses working with an archived customer or vehicle (new documents, new vehicles, transfers). */
export function refuseArchived(db: Db, customerId: string | null | undefined, vehicleId?: string | null): void {
  const c = customerId ? db.get<{ name: string; archived_at: string | null }>("SELECT name, archived_at FROM customers WHERE id = ?", [customerId]) : undefined;
  if (c?.archived_at) throw conflict(`${c.name} is archived — restore them first`);
  const v = vehicleId ? db.get<{ plate: string; archived_at: string | null }>("SELECT plate, archived_at FROM vehicles WHERE id = ?", [vehicleId]) : undefined;
  if (v?.archived_at) throw conflict(`${v.plate} is archived — restore them first`);
}
