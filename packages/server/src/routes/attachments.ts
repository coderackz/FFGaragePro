import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { addAttachment, attachmentInput, deleteAttachment, getAttachment, itemHistory, listAttachments, OWNER_TYPES, ownerRights } from "../attachments";
import { requireAction, sessionUser } from "../auth";
import type { Db } from "../db";

const ownerQuery = z.object({ ownerType: z.enum(OWNER_TYPES), ownerId: z.string().min(1) });

/** Files attached to bills, expenses, supplier payments and manual journals; and each item's history. */
export function attachmentRoutes(app: FastifyInstance, db: Db): void {
  app.get("/api/attachments", async (req) => {
    const q = ownerQuery.parse(req.query);
    requireAction(sessionUser(db, req), ownerRights(q.ownerType).view);
    return { attachments: listAttachments(db, q.ownerType, q.ownerId) };
  });
  app.get<{ Params: { id: string } }>("/api/attachments/:id", async (req) => {
    const user = sessionUser(db, req);
    const a = getAttachment(db, req.params.id);
    requireAction(user, ownerRights(a.ownerType).view);
    return a;
  });
  app.post("/api/attachments", { bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const user = sessionUser(db, req);
    const input = attachmentInput.parse(req.body);
    requireAction(user, ownerRights(input.ownerType).edit);
    return { attachment: addAttachment(db, input, user.id) };
  });
  app.delete<{ Params: { id: string } }>("/api/attachments/:id", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, ownerRights(getAttachment(db, req.params.id).ownerType).edit);
    deleteAttachment(db, req.params.id);
    return { ok: true };
  });
  app.get<{ Params: { entity: string; id: string } }>("/api/history/:entity/:id", async (req) => {
    const entity = z.enum(OWNER_TYPES).parse(req.params.entity);
    requireAction(sessionUser(db, req), ownerRights(entity).view);
    return { entries: itemHistory(db, entity, req.params.id) };
  });
}
