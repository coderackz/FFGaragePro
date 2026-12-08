import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addUser, makeApp, setUp } from "./helpers";

const FIXTURE = join(__dirname, "fixtures", "access-baseline.json");

// Which routes answer 403 for an accountant and for an advisor. Recorded on the three fixed roles,
// so that moving to Owner-made roles can be shown to change nobody's access.
describe("access baseline", () => {
  it("matches the recorded 403s per role", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const tokens = { accountant: await addUser(app, owner, "accountant"), advisor: await addUser(app, owner, "advisor") };
    const routes = [...new Set((app as unknown as { routeList: string[] }).routeList)].sort();

    const actual: Record<string, { accountant: boolean; advisor: boolean }> = {};
    for (const key of routes) {
      const [method = "GET", url = "/"] = key.split(" ");
      const path = url.replace(/:[A-Za-z0-9_]+/g, "x").replace(/\*/g, "x");
      const forbidden = async (token: string) => {
        const res = await app.inject({ method: method as "GET", url: path, headers: { authorization: `Bearer ${token}` }, payload: method === "GET" || method === "DELETE" ? undefined : {} });
        return res.statusCode === 403;
      };
      actual[key] = { accountant: await forbidden(tokens.accountant), advisor: await forbidden(tokens.advisor) };
    }

    if (process.env.UPDATE_ACCESS_BASELINE === "1") writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n");
    expect(actual).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
  });
});
