import type { FastifyInstance } from "fastify";
import { can, dubaiDate, MESSAGE_STATUSES, messageInputSchema, type Action } from "@ffgp/shared";
import { z } from "zod";
import { requireAction, sessionUser } from "../auth";
import type { Db } from "../db";
import { notFound } from "../errors";
import { getMessage, listMessages, queueMessage, retryMessage, statementsDue } from "../messages/outbox";
import { garage } from "./setup";

const listQuery = z.object({
  customerId: z.string().optional(),
  documentId: z.string().optional(),
  receiptId: z.string().optional(),
  status: z.enum(MESSAGE_STATUSES).optional(),
});
const testInput = z.object({ to: z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Enter a valid email address") });

/** Messages: queue an email or log a WhatsApp message, the log, retry, test email, and statements to send. */
export function messageRoutes(app: FastifyInstance, db: Db, onQueued: () => void = () => {}): void {
  // What each caller may see in the log: payslips and employee messages carry salaries (payroll); vendor messages
  // are for people who see purchases; customer and document messages for people in a customer-facing area.
  type Subject = { perms: ReadonlySet<Action> };
  const sees = (user: Subject) => ({
    payslips: can(user, "payroll.view"),
    vendors: can(user, "purchases.view"),
    customers: (["messages.send", "customers.view", "jobs.view", "invoices.view", "payments.view"] as const).some((a) => can(user, a)),
    general: can(user, "messages.send") || can(user, "settings.manage"),
  });
  app.get("/api/messages", async (req) => {
    const user = sessionUser(db, req);
    return { messages: listMessages(db, listQuery.parse(req.query), sees(user)) };
  });

  app.get("/api/messages/statements-due", async (req) => {
    sessionUser(db, req);
    return { customers: statementsDue(db, dubaiDate(new Date().toISOString())) };
  });

  app.get<{ Params: { id: string } }>("/api/messages/:id", async (req) => {
    const user = sessionUser(db, req);
    const m = listMessages(db, { id: req.params.id }, sees(user))[0];
    if (!m) throw notFound("Message not found");
    return { message: m };
  });

  // Room for a 6 MB PDF as base64, above the app's usual 5 MB request limit.
  app.post("/api/messages", { bodyLimit: 10 * 1024 * 1024 }, async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "messages.send");
    const input = messageInputSchema.parse(req.body);
    if (input.event === "payslip") requireAction(user, "payroll.manage");
    const message = queueMessage(db, input, user.id);
    if (message.status === "queued") onQueued();
    return { message };
  });

  app.post<{ Params: { id: string } }>("/api/messages/:id/retry", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "messages.send");
    const m = getMessage(db, req.params.id);
    if (m?.event === "payslip") requireAction(user, "payroll.manage");
    if (m?.purchaseOrderId || m?.supplierId) requireAction(user, "purchases.manage");
    const message = retryMessage(db, req.params.id);
    if (message.status === "queued") onQueued();
    return { message };
  });

  /** A real message through the real sender (the cloud too, when linked), so it proves the whole path works. */
  app.post("/api/messages/test", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "settings.manage");
    const { to } = testInput.parse(req.body);
    const name = garage(db)?.name ?? "your garage";
    const message = queueMessage(db, {
      event: "test", channel: "email", customerId: null, employeeId: null, contactId: null, documentId: null, receiptId: null, recipient: to,
      subject: `Test email from ${name}`,
      body: `This is a test email from ${name}, sent by Fleetfix Garage Pro. If you can read it, email is set up correctly.`,
      attachment: null, dedupeKey: null,
    }, user.id);
    onQueued();
    return { message };
  });
}
