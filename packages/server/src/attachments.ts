import type { Action } from "@ffgp/shared";
import { z } from "zod";
import { newId, now, type Db } from "./db";
import { badRequest, notFound } from "./errors";

/** Files attached to a Books item (a receipt photo, the supplier's PDF): up to 10 per item, photos and PDFs only. */
export const OWNER_TYPES = ["supplier_bill", "expense", "supplier_payment", "manual_journal"] as const;
export type OwnerType = (typeof OWNER_TYPES)[number];
export const MAX_FILES = 10;
const MAX_BYTES = 4 * 1024 * 1024;

/** Which table each kind of item lives in, and what it takes to look at and to change its files. */
const OWNERS: Record<OwnerType, { table: string; view: Action; edit: Action }> = {
  supplier_bill: { table: "supplier_bills", view: "payables.view", edit: "payables.manage" },
  expense: { table: "expenses", view: "payables.view", edit: "payables.manage" },
  supplier_payment: { table: "supplier_payments", view: "payables.view", edit: "payables.manage" },
  manual_journal: { table: "manual_journals", view: "books.view", edit: "books.post" },
};
export const ownerRights = (t: OwnerType) => OWNERS[t];

export const attachmentInput = z.object({
  ownerType: z.enum(OWNER_TYPES),
  ownerId: z.string().min(1),
  fileName: z.string().trim().min(1).max(120),
  dataUrl: z.string().max(6 * 1024 * 1024),
});

const sizeOf = (b64: string) => Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

function checkOwner(db: Db, type: OwnerType, id: string): void {
  if (!db.get(`SELECT 1 FROM ${OWNERS[type].table} WHERE id = ? AND deleted_at IS NULL`, [id])) throw notFound("That item isn't there any more");
}

export function listAttachments(db: Db, type: OwnerType, id: string) {
  return db.all<{ id: string; file_name: string; mime: string; data_base64: string; created_at: string }>(
    "SELECT id, file_name, mime, data_base64, created_at FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY created_at, id", [type, id],
  ).map((a) => ({ id: a.id, fileName: a.file_name, mime: a.mime, size: sizeOf(a.data_base64), createdAt: a.created_at }));
}

export function getAttachment(db: Db, id: string) {
  const a = db.get<{ id: string; owner_type: OwnerType; owner_id: string; file_name: string; mime: string; data_base64: string }>(
    "SELECT id, owner_type, owner_id, file_name, mime, data_base64 FROM attachments WHERE id = ?", [id]);
  if (!a) throw notFound("Attachment not found");
  return { id: a.id, ownerType: a.owner_type, ownerId: a.owner_id, fileName: a.file_name, mime: a.mime, dataUrl: `data:${a.mime};base64,${a.data_base64}` };
}

export function addAttachment(db: Db, input: z.infer<typeof attachmentInput>, userId: string) {
  checkOwner(db, input.ownerType, input.ownerId);
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(input.dataUrl);
  const mime = m?.[1]?.toLowerCase() ?? "";
  if (!m || !(mime.startsWith("image/") || mime === "application/pdf")) throw badRequest("Attach a photo or a PDF");
  if (sizeOf(m[2]!) > MAX_BYTES) throw badRequest("Attach a file under 4 MB");
  const n = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM attachments WHERE owner_type = ? AND owner_id = ?", [input.ownerType, input.ownerId])!.n;
  if (n >= MAX_FILES) throw badRequest(`Up to ${MAX_FILES} files can be attached`);
  const id = newId();
  db.run("INSERT INTO attachments (id, owner_type, owner_id, file_name, mime, data_base64, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    id, input.ownerType, input.ownerId, input.fileName, mime, m[2]!, userId, now(),
  ]);
  return listAttachments(db, input.ownerType, input.ownerId).find((a) => a.id === id)!;
}

export function deleteAttachment(db: Db, id: string): void {
  db.run("DELETE FROM attachments WHERE id = ?", [id]);
}

/** An item's activity (created, edited, voided, deleted), newest first. */
export function itemHistory(db: Db, entity: OwnerType, id: string) {
  return db.all<{ id: string; action: string; before: string | null; after: string | null; user_name: string | null; created_at: string }>(
    `SELECT a.id, a.action, a.before, a.after, u.name AS user_name, a.created_at FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.entity = ? AND a.entity_id = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 200`, [entity, id],
  ).map((r) => ({
    id: r.id, action: r.action, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null, user: r.user_name, createdAt: r.created_at,
  }));
}
