import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { setUpGarage, shooter } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "put", path: string, data?: unknown) => (await (await request[method](`${API}${path}`, { headers, data })).json());
}

test("a walk-in's job card: approved at the counter (stock leaves then), started, QC failed and passed, invoiced", async ({ page, request }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.accept(); });
  const shot = shooter(page, "jobsteps-");
  await page.goto("/");
  await setUpGarage(page);
  const api = await apiAs(page, request);
  const { customer } = await api("post", "/api/customers", { name: "Ahmed", phone: "0501112222" });
  const { part } = await api("post", "/api/parts", { partNo: "OF-1", name: "Oil filter", stocked: true, sellPriceFils: 3500 });
  await api("post", `/api/parts/${part.id}/adjustments`, { reason: "opening", qty: 5, unitCostFils: 2000 });
  const onHand = async () => (await api("get", `/api/parts/${part.id}`)).part.onHand;
  const { document } = await api("post", "/api/documents", {
    type: "jobcard", customerId: customer.id,
    lines: [{ kind: "labour", description: "Oil change", qty: 1, unitPriceFils: 5000, discountPct: 0 }, { kind: "part", description: "Oil filter", qty: 2, unitPriceFils: 3500, discountPct: 0, partId: part.id }],
  });
  await page.goto(`/#/documents/${document.id}`);
  const progress = page.getByTestId("progress");
  await expect(progress.locator("[aria-current=step]")).toHaveText("Open");
  await expect(page.getByLabel("Status")).toHaveCount(0); // no status menu on a job card
  expect(await onHand()).toBe(5);

  await page.getByRole("button", { name: "Record approval" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("In person").check();
  await dialog.getByLabel("Note").fill("Agreed at the counter");
  await dialog.getByRole("button", { name: "Record approval" }).click();
  await expect(page.getByTestId("approval")).toContainText("In person · Ahmed");
  await expect(progress.locator("[aria-current=step]")).toHaveText("Approved");
  expect(await onHand()).toBe(3);
  await shot("approved");

  await page.getByRole("button", { name: "Start work" }).click();
  await expect(progress.locator("[aria-current=step]")).toHaveText("In progress");
  await page.getByRole("button", { name: "Ready for QC" }).click();
  await expect(progress.locator("[aria-current=step]")).toHaveText("QC");
  await page.getByRole("button", { name: "QC failed" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Back to work" })).toBeDisabled();
  await page.getByRole("dialog").getByLabel("QC note").fill("Drain plug weeping");
  await page.getByRole("dialog").getByRole("button", { name: "Back to work" }).click();
  await expect(page.getByTestId("qc")).toContainText("Failed");
  await expect(page.getByTestId("qc")).toContainText("Drain plug weeping");
  await expect(progress.locator("[aria-current=step]")).toHaveText("In progress");

  // Invoicing before QC asks first (declined here).
  page.removeAllListeners("dialog");
  page.once("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await page.getByRole("button", { name: "Create invoice" }).click();
  await expect.poll(() => dialogs.at(-1)).toBe("JC-00001 hasn't passed QC. Invoice anyway?");
  await expect(page.getByText("JC-00001", { exact: true })).toBeVisible();
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.accept(); });

  await page.getByRole("button", { name: "Ready for QC" }).click();
  await page.getByRole("button", { name: "QC passed" }).click();
  await page.getByRole("dialog").getByLabel("QC note").fill("Road test OK");
  await page.getByRole("dialog").getByRole("button", { name: "QC passed" }).click();
  await expect(page.getByTestId("qc")).toContainText("Passed");
  await expect(progress.locator("[aria-current=step]")).toHaveText("Completed");
  await shot("completed");

  const before = dialogs.length;
  await page.getByRole("button", { name: "Create invoice" }).click();
  await expect(page.getByText("INV-00001", { exact: true })).toBeVisible();
  expect(dialogs.slice(before).filter((m) => m.includes("hasn't passed QC"))).toEqual([]);
  expect(await onHand()).toBe(3);
});
