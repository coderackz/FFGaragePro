import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { addDays, dubaiDate } from "@ffgp/shared";
import { setUpGarage, shooter, waitSaved } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "put" | "patch", path: string, data?: unknown) => (await (await request[method](`${API}${path}`, { headers, data })).json());
}
const today = () => dubaiDate(new Date().toISOString());
const LABOUR = { kind: "labour", description: "Service", qty: 1, unitPriceFils: 10000, discountPct: 0 };

test("dates chosen on a job card, an estimate, a back-dated invoice, its payment and a purchase order", async ({ page, request }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.accept(); });
  const shot = shooter(page, "dates-");
  await page.goto("/");
  await setUpGarage(page);
  const api = await apiAs(page, request);
  await api("put", "/api/settings/books", { startDate: addDays(today(), -40) });
  const { customer } = await api("post", "/api/customers", { name: "Fleet LLC", kind: "company", creditAllowed: true, termsDays: 30 });

  // Job card: date in two days ago, promised for tomorrow.
  const job = (await api("post", "/api/documents", { type: "jobcard", customerId: customer.id, lines: [LABOUR] })).document;
  await page.goto(`/#/documents/${job.id}`);
  await expect(page.getByLabel("Date in")).toHaveValue(today());
  await page.getByLabel("Date in").fill(addDays(today(), -2));
  await page.getByLabel("Promised by").fill(addDays(today(), 1));
  await waitSaved(page);
  expect((await api("get", `/api/documents/${job.id}`)).document).toMatchObject({ docDate: addDays(today(), -2), promisedDate: addDays(today(), 1) });
  await shot("jobcard");

  // Estimate: valid for two weeks.
  const est = (await api("post", "/api/documents", { type: "estimate", customerId: customer.id, lines: [LABOUR] })).document;
  await page.goto(`/#/documents/${est.id}`);
  await page.getByLabel("Valid until").fill(addDays(today(), 14));
  await waitSaved(page);
  expect((await api("get", `/api/documents/${est.id}`)).document).toMatchObject({ docDate: today(), validUntil: addDays(today(), 14) });

  // Invoice: blank on the draft, dated five days ago, issued (the confirm names the date).
  const inv = (await api("post", "/api/documents", { type: "invoice", customerId: customer.id, lines: [LABOUR] })).document;
  await page.goto(`/#/documents/${inv.id}`);
  await expect(page.getByLabel("Invoice date")).toHaveValue("");
  const day = addDays(today(), -5);
  await page.getByLabel("Invoice date").fill(day);
  await waitSaved(page);
  await page.getByRole("button", { name: "Issue invoice" }).click();
  await expect(page.getByText(`${inv.number} issued`)).toBeVisible();
  expect(dialogs.at(-1)).toMatch(/^Issue this tax invoice dated /);
  const issued = (await api("get", `/api/documents/${inv.id}`)).document;
  expect(issued).toMatchObject({ docDate: day, issuedAt: `${day}T08:00:00.000Z`, dueDate: addDays(day, 30) });
  await expect(page.getByLabel("Invoice date")).toBeDisabled();

  // Its payment, received yesterday.
  await page.getByRole("button", { name: "Record payment" }).click();
  await page.getByRole("dialog").getByLabel("Received on").fill(addDays(today(), -1));
  await page.getByRole("dialog").getByRole("button", { name: /^Record / }).click();
  await expect(page.getByText(`${inv.number} fully paid`)).toBeVisible();
  const receipts = (await api("get", `/api/receipts?customerId=${customer.id}`)).receipts;
  expect(dubaiDate(receipts[0].receivedAt)).toBe(addDays(today(), -1));
  await shot("invoice");

  // Purchase order: ordered three days ago, expected tomorrow, received yesterday.
  const { supplier } = await api("post", "/api/suppliers", { name: "Al Futtaim Parts" });
  const { part } = await api("post", "/api/parts", { partNo: "OF-1", name: "Oil filter", stocked: true, sellPriceFils: 3500 });
  const po = (await api("post", "/api/purchase-orders", { supplierId: supplier.id, lines: [{ partId: part.id, description: "Oil filter", qty: 2, unitCostFils: 1500 }] })).purchaseOrder;
  await page.goto(`/#/purchase-orders/${po.id}`);
  await page.getByLabel("Order date").fill(addDays(today(), -3));
  await page.getByLabel("Expected date").fill(addDays(today(), 1));
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByText("Marked as sent")).toBeVisible();
  expect((await api("get", `/api/purchase-orders/${po.id}`)).purchaseOrder).toMatchObject({ orderDate: addDays(today(), -3), expectedDate: addDays(today(), 1), status: "sent" });
  // Sent: a date change saves straight away.
  await page.getByLabel("Expected date").fill(addDays(today(), 2));
  await expect.poll(async () => (await api("get", `/api/purchase-orders/${po.id}`)).purchaseOrder.expectedDate).toBe(addDays(today(), 2));
  await page.getByRole("button", { name: "Receive delivery" }).click();
  await page.getByRole("dialog").getByLabel("Received on").fill(addDays(today(), -1));
  await page.getByRole("dialog").getByRole("button", { name: "Record delivery" }).click();
  await expect.poll(async () => (await api("get", `/api/purchase-orders/${po.id}`)).purchaseOrder.receipts?.[0]?.receivedDate).toBe(addDays(today(), -1));
  await shot("purchase-order");
});
