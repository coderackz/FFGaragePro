import { describe, expect, it } from "vitest";
import { approveJob, call, createPart, makeApp, onHand, setUp } from "./helpers";

async function garage(belowZero?: "block") {
  const app = await makeApp();
  const owner = await setUp(app);
  if (belowZero) await call(app, "PUT", "/api/settings/inventory", owner, { belowZero });
  const part = await createPart(app, owner, {}, { qty: 2, unitCostFils: 2000 });
  const customer = (await call(app, "POST", "/api/customers", owner, { name: "Ahmed" })).body.customer;
  const jobCard = (qty: number) =>
    call(app, "POST", "/api/documents", owner, {
      type: "jobcard", customerId: customer.id,
      lines: [{ kind: "part", description: "Oil filter", qty, unitPriceFils: 3500, discountPct: 0, partId: part.id }],
    });
  return { app, owner, part, jobCard };
}

describe("stock below zero", () => {
  it("block refuses an approved job card's edit that would go below zero", async () => {
    const { app, owner, part, jobCard } = await garage("block");
    const jc = (await jobCard(1)).body.document;
    await approveJob(app, owner, jc.id);
    expect(await onHand(app, owner, part.id)).toBe(1);
    const line = (qty: number) => ({ kind: "part", description: "Oil filter", qty, unitPriceFils: 3500, discountPct: 0, partId: part.id });
    const refused = await call(app, "PUT", `/api/documents/${jc.id}/lines`, owner, { lines: [line(3)] });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "out_of_stock", error: "Only 1 each of OF-1001 in stock" });
    expect(await onHand(app, owner, part.id)).toBe(1);
    expect((await call(app, "PUT", `/api/documents/${jc.id}/lines`, owner, { lines: [line(2)] })).status).toBe(200);
    expect(await onHand(app, owner, part.id)).toBe(0);
  });

  it("an Open job card is never refused for stock; its approval goes through and says what is short", async () => {
    const { app, owner, part, jobCard } = await garage("block");
    const jc = await jobCard(5);
    expect(jc.status).toBe(200);
    const res = await call(app, "POST", `/api/documents/${jc.body.document.id}/approve`, owner, { via: "phone", byName: "Ahmed", declined: [] });
    expect(res.status).toBe(200);
    expect(res.body.warning).toBe("Not enough on the shelf: OF-1001 is at -3 each. Order more.");
    expect(await onHand(app, owner, part.id)).toBe(-3);
  });

  it("warn keeps today's behaviour", async () => {
    const { app, owner, part, jobCard } = await garage();
    const jc = await jobCard(3);
    expect(jc.status).toBe(200);
    await approveJob(app, owner, jc.body.document.id);
    expect(await onHand(app, owner, part.id)).toBe(-1);
  });
});
