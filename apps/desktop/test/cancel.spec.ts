import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { setUpGarage, shooter } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "put", path: string, data?: unknown) => (await (await request[method](`${API}${path}`, { headers, data })).json());
}

test("cancel a job card (one part fitted, one back on the shelf) and an issued invoice", async ({ page, request }) => {
  page.on("dialog", (d) => void d.accept());
  const shot = shooter(page, "cancel-");
  await page.goto("/");
  await setUpGarage(page);
  const api = await apiAs(page, request);
  const { customer } = await api("post", "/api/customers", { name: "Ahmed", phone: "0501112222" });
  const stocked = async (partNo: string, name: string) => {
    const { part } = await api("post", "/api/parts", { partNo, name, stocked: true, sellPriceFils: 3500 });
    await api("post", `/api/parts/${part.id}/adjustments`, { reason: "opening", qty: 5, unitCostFils: 2000 });
    return part.id as string;
  };
  const filter = await stocked("OF-1", "Oil filter");
  const plug = await stocked("SP-1", "Spark plug");
  const onHand = async (id: string) => (await api("get", `/api/parts/${id}`)).part.onHand;
  const { document } = await api("post", "/api/documents", {
    type: "jobcard", customerId: customer.id,
    lines: [
      { kind: "part", description: "Oil filter", qty: 2, unitPriceFils: 3500, discountPct: 0, partId: filter },
      { kind: "part", description: "Spark plug", qty: 1, unitPriceFils: 3500, discountPct: 0, partId: plug },
    ],
  });
  await page.goto(`/#/documents/${document.id}`);
  await page.getByRole("button", { name: "Record approval" }).click();
  await page.getByRole("dialog").getByLabel("In person").check();
  await page.getByRole("dialog").getByRole("button", { name: "Record approval" }).click();
  await page.getByRole("button", { name: "Start work" }).click();
  await expect(page.getByTestId("progress").locator("[aria-current=step]")).toHaveText("In progress");
  expect([await onHand(filter), await onHand(plug)]).toEqual([3, 4]);

  await page.getByRole("button", { name: "Cancel job card", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Cancel JC-00001" })).toBeVisible();
  await expect(dialog.getByText("Parts on this job")).toBeVisible();
  await expect(dialog.getByText("Untick parts that were fitted or used — they stay on this job as used.")).toBeVisible();
  const cancelIt = dialog.getByRole("button", { name: "Cancel job card" });
  await expect(cancelIt).toBeDisabled(); // a remark is required
  await dialog.getByLabel("Return to shelf: Spark plug").uncheck();
  await dialog.getByLabel("Remark").fill("Customer took the car away");
  await shot("01-dialog");
  await cancelIt.click();

  const banner = page.getByTestId("cancelled-banner");
  await expect(banner).toContainText("Cancelled by Rashid Khan on");
  await expect(banner).toContainText("Customer took the car away");
  await expect(page.getByRole("button", { name: "Cancel job card", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("progress")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Start work" })).toHaveCount(0);
  expect([await onHand(filter), await onHand(plug)]).toEqual([5, 4]); // the filter is back; the plug stays used
  await shot("02-banner");

  // Hidden from the list until asked for.
  await page.getByRole("navigation").getByRole("link", { name: "Job Cards", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Job Cards" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "JC-00001" })).toHaveCount(0);
  await page.getByLabel("Show cancelled").check();
  await expect(page.getByRole("row", { name: /JC-00001.*Cancelled/ })).toBeVisible();
  await shot("03-list");

  // An issued invoice is cancelled by a credit note.
  const inv = (await api("post", "/api/documents", { type: "invoice", customerId: customer.id, lines: [{ kind: "labour", description: "Diagnosis", qty: 1, unitPriceFils: 10000, discountPct: 0 }] })).document;
  await api("post", `/api/documents/${inv.id}/issue`, {});
  await page.goto(`/#/documents/${inv.id}`);
  await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
  await expect(page.getByRole("dialog").getByText(/This issues credit note for AED 105.00\./)).toBeVisible();
  await page.getByRole("dialog").getByLabel("Remark").fill("Billed to the wrong customer");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel invoice" }).click();
  await expect(page.getByTestId("cancelled-banner")).toContainText(/credited by CN-/);
  await shot("04-invoice");
});
