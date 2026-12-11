import { attachmentRoutes } from "./routes/attachments";
import { hostname } from "node:os";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { ZodError } from "zod";
import { installAccess } from "./access";
import { LoginThrottle } from "./auth";
import { Db } from "./db";
import { HttpError } from "./errors";
import type { NumberSource } from "./numbering";
import { deviceGuard, NETWORK_PORT, networkRoutes, type NetworkStatus } from "./network";
import { mailerFor } from "./messages/mailer";
import { startOutbox } from "./messages/outbox";
import { postAllPending } from "./books/pending";
import { bookRoutes } from "./routes/books";
import { contactRoutes } from "./routes/contacts";
import { payablesRoutes } from "./routes/payables";
import { vatRoutes } from "./routes/vat";
import { payrollRoutes } from "./routes/payroll";
import { assetRoutes } from "./routes/assets";
import { templateRoutes } from "./routes/templates";
import { promoRoutes } from "./routes/promo";
import { integrationRoutes } from "./routes/integrations";
import type { IntegrationOptions } from "./integrations/store";
import { accountingPushers, integrationRunner, type IntegrationRunner } from "./integrations/runner";
import { messageRoutes } from "./routes/messages";
import { customerRoutes } from "./routes/customers";
import { documentRoutes } from "./routes/documents";
import { inventoryRoutes } from "./routes/inventory";
import { partRoutes } from "./routes/parts";
import { purchaseRoutes } from "./routes/purchases";
import { receiptRoutes } from "./routes/receipts";
import { reportRoutes } from "./routes/reports";
import { settingsRoutes } from "./routes/settings";
import { setupRoutes } from "./routes/setup";
import { syncIssueRoutes } from "./routes/sync-issues";
import { roleRoutes } from "./routes/roles";
import { userRoutes } from "./routes/users";

export interface AppOptions {
  dataDir: string;
  logger?: boolean;
  /** Clock for lockouts and pairing codes (tests move it forward). */
  now?: () => number;
  /** Port used when sharing with other PCs. */
  networkPort?: number;
  /** Filled in by startServer: whether the network listener is up, or why not. */
  networkStatus?: NetworkStatus;
  /**
   * Hosted by Fleetfix Cloud: the browser app is served from the same origin (no CORS), any address may call
   * (sign-in protects it, not LAN pairing), and main-computer sharing doesn't exist.
   */
  cloud?: boolean;
  /**
   * Fleetfix Cloud's checks (setup code, read-only), run on every request with the route Fastify actually matched
   * (`route` is the pattern, e.g. "/api/setup", or undefined when nothing matched), so encoded or odd paths can't
   * slip past a check on the raw URL. Throw an HttpError to refuse.
   */
  guard?: (req: FastifyRequest, route: string | undefined) => void;
  /** Sign-in lockouts, kept by the caller so they outlive this app instance (the cloud closes idle garages). */
  loginThrottle?: LoginThrottle;
  /** A cloud-linked PC: numbers from the cloud when it answers, else from this PC's own series. Absent: as before. */
  numbers?: NumberSource;
  /**
   * This server is where the garage's email goes out from (its one sender): a PC or main computer that isn't linked
   * to the cloud. The cloud sends for linked garages itself (apps/cloud outbox), so its garage apps leave this off.
   */
  sendsMessages?: { place: string; everyMs?: number; retryMinutes?: readonly number[] };
  /** Called when an email is queued (the cloud uses it to send soon). */
  onMessageQueued?: () => void;
  /**
   * This server posts the garage's books (automatic entries, manual journals): the cloud's garage apps, or a PC or
   * main computer that isn't linked. A linked PC leaves it off and gets the entries by sync.
   */
  postsBooks?: boolean;
  /** Integrations (WhatsApp Business API, Zoho Books, QuickBooks) run here: the cloud's garage apps, the e2e dev server. */
  integrations?: IntegrationOptions;
}

/** The app's own pages: Electron (file:// sends "null") and local dev servers. */
const allowedOrigin = (origin: string | undefined) =>
  !origin || origin === "null" || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

export type GarageAppInstance = FastifyInstance & { db: Db; integrations: IntegrationRunner | null; routeList: string[] };

export async function buildApp(options: AppOptions): Promise<GarageAppInstance> {
  const db = Db.open(options.dataDir);
  db.device = options.cloud ? "Fleetfix cloud" : hostname();
  // Closing drops every connection, including spare ones a browser opened ahead of time without a request yet;
  // otherwise a restart (sharing on/off, linking to the cloud) waits for them to time out (~1 minute).
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 5 * 1024 * 1024, forceCloseConnections: true });
  // Every route buildApp registers, as "METHOD /url" (the access baseline test walks this list).
  const routeList: string[] = [];
  app.decorate("routeList", routeList);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) if (method !== "OPTIONS" && method !== "HEAD") routeList.push(`${method} ${route.url}`);
  });
  // Before any route: each one gets its rule from ROUTE_ACCESS, and one without a rule stops the app here.
  installAccess(app, db);
  const now = options.now ?? Date.now;
  if (!options.cloud) {
    // The screens load from file:// (Electron) or a dev server; web pages from anywhere else get no access.
    await app.register(cors, {
      origin: (origin, cb) => cb(null, allowedOrigin(origin) ? (origin ?? true) : false),
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    });
    app.addHook("onRequest", deviceGuard(db, now));
  }

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError) {
      const issues = error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      return reply.status(400).send({ error: issues[0]?.message ?? "Invalid input", issues });
    }
    if (error instanceof HttpError) return reply.status(error.status).send({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (error as Error).message });
    app.log.error(error);
    return reply.status(500).send({ error: "Something went wrong. Please try again." });
  });

  if (options.guard) {
    const guard = options.guard;
    app.addHook("onRequest", async (req) => guard(req, req.routeOptions.url));
  }

  app.get("/api/health", async () => ({ ok: true }));
  // One lockout for every place a password is typed (sign-in and the Owner's approval of a discount).
  const throttle = options.loginThrottle ?? new LoginThrottle();
  setupRoutes(app, db, now, throttle);
  if (!options.cloud) networkRoutes(app, db, { now, port: options.networkPort ?? NETWORK_PORT, status: options.networkStatus ?? { listening: false, error: null } });
  settingsRoutes(app, db);
  userRoutes(app, db);
  roleRoutes(app, db);
  customerRoutes(app, db);
  contactRoutes(app, db);
  const documents = documentRoutes(app, db, options.numbers, { throttle, clock: now });
  partRoutes(app, db);
  inventoryRoutes(app, db);
  // A message just queued here (an email to a customer or a vendor): sent now, not at the next round.
  const kickOutbox = () => {
    options.onMessageQueued?.();
    outbox?.kick();
  };
  purchaseRoutes(app, db, documents, options.numbers, kickOutbox);
  syncIssueRoutes(app, db);
  reportRoutes(app, db);
  receiptRoutes(app, db, options.numbers);
  const outbox = options.sendsMessages ? startOutbox(db, { mailerFor: () => mailerFor(db), ...options.sendsMessages }) : null;
  bookRoutes(app, db, { posts: !!options.postsBooks, numbers: options.numbers });
  payablesRoutes(app, db, { posts: !!options.postsBooks, numbers: options.numbers });
  vatRoutes(app, db, { posts: !!options.postsBooks });
  payrollRoutes(app, db, { posts: !!options.postsBooks });
  assetRoutes(app, db);
  templateRoutes(app, db);
  attachmentRoutes(app, db);
  promoRoutes(app, db);
  integrationRoutes(app, db, options.integrations);
  const integrations = options.integrations ? integrationRunner(db, options.integrations, accountingPushers(options.integrations)) : null;
  const integrationTimer = integrations && options.integrations?.ownLoopMs
    ? setInterval(() => void integrations.runOnce(new Date()).catch((e) => console.error("Integrations:", e)), options.integrations.ownLoopMs)
    : null;
  integrationTimer?.unref?.();
  if (options.postsBooks) {
    // The books catch up after every change made here (idempotent: each event posts once).
    app.addHook("onResponse", async (req, reply) => {
      if (req.method === "GET" || reply.statusCode >= 300) return;
      try {
        await postAllPending(db);
      } catch (error) {
        console.error("Books:", error);
      }
    });
  }
  messageRoutes(app, db, kickOutbox);
  // One hook, in this order: the email in flight is finished and written before the database closes.
  if (integrationTimer) app.addHook("onClose", async () => clearInterval(integrationTimer));
  app.addHook("onClose", async () => {
    await outbox?.stop();
    db.close();
  });
  return Object.assign(app, { db, integrations, routeList }) as unknown as GarageAppInstance;
}
