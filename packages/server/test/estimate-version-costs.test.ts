import { describe, expect, it } from "vitest";
import { addUser, call, createPart, makeApp, setUp } from "./helpers";

describe("an estimate's saved versions", () => {
  it("never carry costs, whoever re-estimated (an advisor fetching one sees no costs or margins)", async () => {
    const app = await makeApp();
    const owner = await setUp(app);
    const advisor = await addUser(app, owner, "advisor");
    const part = await createPart(app, owner, {}, { qty: 5, unitCostFils: 2500 });
    const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
    const est = (await call(app, "POST", "/api/documents", owner, {
      type: "estimate", customerId: customer.id, lines: [{ kind: "part", description: "Oil filter", qty: 1, unitPriceFils: 12500, discountPct: 0, partId: part.id }],
    })).body.document;
    // The Owner sees costs on the live estimate.
    expect((await call(app, "GET", `/api/documents/${est.id}`, owner)).body.document.partsCostFils).toBe(2500);
    expect((await call(app, "PATCH", `/api/documents/${est.id}`, owner, { status: "sent" })).status).toBe(200);
    expect((await call(app, "POST", `/api/documents/${est.id}/revise`, owner, {})).status).toBe(200);

    const v = await call(app, "GET", `/api/documents/${est.id}/versions/0`, advisor);
    expect(v.status).toBe(200);
    const json = JSON.stringify(v.body.document);
    for (const key of ["costFils", "partsCostFils", "marginFils"]) expect(json).not.toContain(`"${key}"`);
    expect(v.body.document.lines[0].description).toBe("Oil filter");
  });
});
