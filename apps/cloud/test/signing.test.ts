import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { api, garageReady, startCloud } from "./helpers";

const SIGNATURE = `data:image/png;base64,${"iVBORw0KGgo".repeat(10)}`;

async function estimateWithLink(cloud: { url: string; admin: { createGarage: Function } }) {
  const { token } = await garageReady(cloud, "alquoz-auto");
  const g = { garage: "alquoz-auto", token };
  const customer = (await api(cloud.url, "POST", "/api/customers", { ...g, body: { name: "Ahmed", phone: "0501112222" } })).body.customer;
  const est = (await api(cloud.url, "POST", "/api/documents", { ...g, body: { type: "estimate", customerId: customer.id, lines: [{ kind: "labour", description: "Brake pads fitting", qty: 1, unitPriceFils: 15000, discountPct: 0 }] } })).body.document;
  const link = (await api(cloud.url, "POST", `/api/documents/${est.id}/signing-link`, { ...g, body: {} })).body;
  return { g, est, link };
}

describe("the client's signing link at the cloud", () => {
  it("is reached at /api/sign/<garage code>/<token> without signing in, and the garage sees the approval", async () => {
    const cloud = await startCloud();
    const { g, est, link } = await estimateWithLink(cloud);
    const page = await api(cloud.url, "GET", `/api/sign/alquoz-auto/${link.token}`);
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ state: "open", estimate: { number: est.number } });
    // The wrong garage code finds nothing.
    expect((await api(cloud.url, "GET", `/api/sign/someone-else/${link.token}`)).status).toBe(404);
    const signed = await api(cloud.url, "POST", `/api/sign/alquoz-auto/${link.token}`, { body: { name: "Ahmed Ali", signature: SIGNATURE, declined: [], agree: true } });
    expect(signed.body.state).toBe("signed");
    const seen = (await api(cloud.url, "GET", `/api/documents/${est.id}`, g)).body.document;
    expect(seen).toMatchObject({ status: "approved", approval: { via: "link", byName: "Ahmed Ali" } });
  });

  it("allows 30 calls per address per 10 minutes", async () => {
    const cloud = await startCloud();
    const { link } = await estimateWithLink(cloud);
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) codes.push((await api(cloud.url, "GET", `/api/sign/alquoz-auto/${link.token}`)).status);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes[30]).toBe(429);
    // Signed-in garage calls aren't limited.
    expect((await api(cloud.url, "GET", "/api/health")).status).toBe(200);
  });

  it("serves the signing page for /sign/<garage code>/<token>", async () => {
    const webDir = mkdtempSync(join(tmpdir(), "ffgp-web-"));
    writeFileSync(join(webDir, "index.html"), "<html>app</html>");
    writeFileSync(join(webDir, "sign.html"), "<html>sign</html>");
    const cloud = await startCloud({ webDir });
    expect(await (await fetch(`${cloud.url}/sign/alquoz-auto/abc123`)).text()).toBe("<html>sign</html>");
    expect(await (await fetch(`${cloud.url}/documents`)).text()).toBe("<html>app</html>");
  });
});
