import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { addUser, approveJob, call, createPart, setUp, tempDir } from "./helpers";

/** A cloud-linked PC: every number comes from the cloud's series, so a refused save must not use one up. */
async function linkedGarage() {
  let asked = 0;
  let seq = 0;
  const kinds: string[] = [];
  const app = await buildApp({ dataDir: tempDir(), numbers: { next: async (kind: string) => (asked++, kinds.push(kind), { series: "", seq: ++seq }), offlineSeries: "P1" } });
  const owner = await setUp(app);
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
  return { app, owner, customer, asked: () => asked, kinds };
}

describe("refused saves don't use up numbers", () => {
  it("a discount waiting for approval takes no number", async () => {
    const { app, owner, customer, asked } = await linkedGarage();
    try {
      app.db.run("UPDATE roles SET max_discount_pct = 10 WHERE id = 'advisor'");
      const advisor = await addUser(app, owner, "advisor");
      const before = asked();
      const refused = await call(app, "POST", "/api/documents", advisor, {
        type: "invoice", customerId: customer.id, lines: [{ kind: "labour", description: "Service", qty: 1, unitPriceFils: 10000, discountPct: 20 }],
      });
      expect(refused.body.code).toBe("discount_approval");
      expect(asked()).toBe(before);
    } finally {
      await app.close();
    }
  });

  it("a job card refused for stock takes no number when converted from an approved estimate", async () => {
    const { app, owner, customer, asked } = await linkedGarage();
    try {
      await call(app, "PUT", "/api/settings/inventory", owner, { belowZero: "block" });
      const part = await createPart(app, owner, {}, { qty: 1, unitCostFils: 2000 });
      const lines = [{ kind: "part", description: "Oil filter", qty: 3, unitPriceFils: 3500, discountPct: 0, partId: part.id }];
      const est = (await call(app, "POST", "/api/documents", owner, { type: "estimate", customerId: customer.id, lines })).body.document;
      await call(app, "POST", `/api/documents/${est.id}/approve`, owner, { via: "phone", byName: "Ahmed", declined: [] });
      const before = asked();
      // A new job card is Open and takes nothing, so only an approved estimate's job card can be refused.
      expect((await call(app, "POST", `/api/documents/${est.id}/convert`, owner)).body.code).toBe("out_of_stock");
      expect(asked()).toBe(before);
    } finally {
      await app.close();
    }
  });

  it("cancelling a job card or an estimate takes no credit-note number (only an issued invoice's cancel does)", async () => {
    const { app, owner, customer, kinds } = await linkedGarage();
    try {
      const lines = [{ kind: "labour", description: "Service", qty: 1, unitPriceFils: 10000, discountPct: 0 }];
      const job = (await call(app, "POST", "/api/documents", owner, { type: "jobcard", customerId: customer.id, lines })).body.document;
      await approveJob(app, owner, job.id);
      const est = (await call(app, "POST", "/api/documents", owner, { type: "estimate", customerId: customer.id, lines })).body.document;
      expect((await call(app, "PATCH", `/api/documents/${est.id}`, owner, { status: "sent" })).status).toBe(200);
      kinds.length = 0;
      expect((await call(app, "POST", `/api/documents/${job.id}/cancel`, owner, { remark: "Customer declined" })).status).toBe(200);
      expect((await call(app, "POST", `/api/documents/${est.id}/cancel`, owner, { remark: "Customer declined" })).status).toBe(200);
      expect(kinds).toEqual([]);
      // An issued invoice's cancel does reserve one, for its credit note.
      const inv = (await call(app, "POST", "/api/documents", owner, { type: "invoice", customerId: customer.id, lines })).body.document;
      expect((await call(app, "POST", `/api/documents/${inv.id}/issue`, owner, {})).status).toBe(200);
      kinds.length = 0;
      expect((await call(app, "POST", `/api/documents/${inv.id}/cancel`, owner, { remark: "Wrong customer" })).status).toBe(200);
      expect(kinds).toEqual(["credit_note"]);
    } finally {
      await app.close();
    }
  });
});
