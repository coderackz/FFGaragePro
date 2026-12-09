import type { FastifyInstance } from "fastify";
import { requireAction, sessionUser } from "../auth";
import type { Db } from "../db";
import { badRequest } from "../errors";
import { whatsappRoutes } from "../integrations/whatsapp";
import { accountingRoutes } from "../integrations/oauth";
import { zohoAdapter } from "../integrations/zoho";
import { quickbooksAdapter } from "../integrations/quickbooks";
import { clearFailures, failuresOf, hookBase, PROVIDERS, retryAll, saveConfig, statusOf, type IntegrationOptions, type Provider } from "../integrations/store";

export const providerOf = (p: string): Provider => {
  if (!(PROVIDERS as readonly string[]).includes(p)) throw badRequest("Unknown integration");
  return p as Provider;
};

/** Settings → Integrations. Only where integrations run (`o`); elsewhere the page is told they're not available. */
export function integrationRoutes(app: FastifyInstance, db: Db, o: IntegrationOptions | undefined): void {
  app.get("/api/integrations", async (req) => {
    requireAction(sessionUser(db, req), "integrations.manage");
    if (!o) return { available: false, status: statusOf(db), failures: [] };
    return { available: true, hookBase: hookBase(o), status: statusOf(db), failures: failuresOf(db) };
  });
  // What's connected, for everyone sending messages (no secrets; synced to PCs from the cloud).
  app.get("/api/integrations/status", async (req) => {
    sessionUser(db, req);
    const s = statusOf(db);
    return { whatsapp: !!s.whatsapp?.connected, zoho: !!s.zoho?.connected, quickbooks: !!s.quickbooks?.connected };
  });
  if (!o) return;
  whatsappRoutes(app, db, o);
  accountingRoutes(app, db, o, zohoAdapter);
  accountingRoutes(app, db, o, quickbooksAdapter);
  app.post<{ Params: { provider: string } }>("/api/integrations/:provider/disconnect", async (req) => {
    const user = sessionUser(db, req);
    requireAction(user, "integrations.manage");
    const p = providerOf(req.params.provider);
    saveConfig(db, user.id, p, null);
    clearFailures(db, p);
    return { status: statusOf(db) };
  });
  app.post<{ Params: { provider: string } }>("/api/integrations/:provider/retry", async (req) => {
    requireAction(sessionUser(db, req), "integrations.manage");
    retryAll(db, providerOf(req.params.provider));
    return { failures: failuresOf(db) };
  });
}
