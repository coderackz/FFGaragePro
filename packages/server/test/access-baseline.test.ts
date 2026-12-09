import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addUser, makeApp, setUp } from "./helpers";

const FIXTURE = join(__dirname, "fixtures", "access-baseline.json");

// Public or token-less routes (setup, auth/login, pairing, public signing, health) are not gated by role,
// so they are recorded as false/false on purpose. Logout is not probed: it would end the shared sessions.
const NOT_PROBED = new Set(["POST /api/auth/logout"]);

// Which routes answer 403 for an accountant and for an advisor. Recorded on the three fixed roles,
// so that moving to Owner-made roles can be shown to change nobody's access.
describe("access baseline", () => {
  it("matches the recorded 403s per role", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const tokens = { accountant: await addUser(app, owner, "accountant"), advisor: await addUser(app, owner, "advisor") };
    const routes = [...new Set(app.routeList)].sort();

    const actual: Record<string, { accountant: boolean; advisor: boolean }> = {};
    for (const key of routes) {
      const space = key.indexOf(" ");
      const method = key.slice(0, space);
      const url = key.slice(space + 1);
      const path = url.replace(/:[A-Za-z0-9_]+/g, "x").replace(/\*/g, "x");
      if (NOT_PROBED.has(key)) {
        actual[key] = { accountant: false, advisor: false };
        continue;
      }
      const forbidden = async (token: string) => {
        const res = await app.inject({ method: method as "GET", url: path, headers: { authorization: `Bearer ${token}` }, payload: method === "GET" || method === "DELETE" ? undefined : {} });
        return res.statusCode === 403;
      };
      actual[key] = { accountant: await forbidden(tokens.accountant), advisor: await forbidden(tokens.advisor) };
      // A probe must never change another probe's authentication.
      for (const [role, token] of Object.entries(tokens)) {
        const me = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: `Bearer ${token}` } });
        if (me.statusCode !== 200) throw new Error(`${key} ended the ${role} session (GET /api/me -> ${me.statusCode})`);
      }
    }

    if (process.env.UPDATE_ACCESS_BASELINE === "1") writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n");
    expect(actual).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
  });
});
