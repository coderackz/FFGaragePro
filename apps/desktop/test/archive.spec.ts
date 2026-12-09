import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { setUpGarage, shooter, waitSaved } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "put", path: string, data?: unknown) => (await (await request[method](`${API}${path}`, { headers, data })).json());
}

test("transfer a car, delete a customer with no history, archive and restore one with history", async ({ page, request }) => {
  const shot = shooter(page, "archive-");
  await page.goto("/");
  await setUpGarage(page);
  const api = await apiAs(page, request);
  const ahmed = (await api("post", "/api/customers", { name: "Ahmed", phone: "0501112222" })).customer;
  const sara = (await api("post", "/api/customers", { name: "Sara", phone: "0503334444" })).customer;
  const car = (await api("post", "/api/vehicles", { customerId: ahmed.id, plate: "D 11111", make: "Toyota", model: "Camry" })).vehicle;
  await api("post", "/api/vehicles", { customerId: ahmed.id, plate: "D 22222", make: "Nissan", model: "Patrol" });
  const job = (await api("post", "/api/documents", {
    type: "jobcard", customerId: ahmed.id, vehicleId: car.id,
    lines: [{ kind: "labour", description: "Diagnosis", qty: 1, unitPriceFils: 10000, discountPct: 0 }],
  })).document;

  // Transfer: Edit the car, change the owner from the list.
  await page.goto(`/#/customers/${ahmed.id}`);
  await page.getByRole("button", { name: "Edit D 11111" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Owner (customer)").click();
  await page.getByPlaceholder("Search name, phone or plate…").fill("Sara");
  await page.getByRole("button", { name: /^Sara/ }).click();
  await expect(dialog.getByText(`1 open estimate/job card(s) stay with Ahmed: ${job.number}`)).toBeVisible();
  await shot("01-transfer");
  await dialog.getByRole("button", { name: "Save vehicle" }).click();
  await expect(page.getByText("D 11111 moved to Sara")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit D 11111" })).toHaveCount(0);
  await expect(page.getByRole("row", { name: new RegExp(job.number) })).toBeVisible(); // Ahmed keeps the old job card

  // Ahmed's open job card keeps the car (now Sara's) and still saves.
  await page.goto(`/#/documents/${job.id}`);
  await expect(page.getByRole("combobox", { name: "Vehicle", exact: true })).toHaveValue(car.id);
  await page.getByPlaceholder("Customer complaint, findings, technician notes…").fill("Noise from the front left");
  await waitSaved(page);

  await page.goto(`/#/customers/${sara.id}`);
  await page.getByRole("button", { name: "History D 11111" }).click();
  await expect(page.getByRole("dialog").getByRole("row", { name: new RegExp(`${job.number}.*Ahmed`) })).toBeVisible();
  await page.keyboard.press("Escape");

  // A customer with no history is deleted outright, and the person is told what happens.
  const temp = (await api("post", "/api/customers", { name: "Temp Customer" })).customer;
  await page.goto(`/#/customers/${temp.id}`);
  await expect(page.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(/#\/customers$/);
  await expect(page.getByRole("cell", { name: "Temp Customer" })).toHaveCount(0);

  // A customer with history is archived — refused while a job card is open.
  await page.goto(`/#/customers/${ahmed.id}`);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Archiving Ahmed also archives 1 vehicle. Their history stays.")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByText(`Finish or cancel ${job.number} first`)).toBeVisible();
  await api("post", `/api/documents/${job.id}/cancel`, { remark: "Customer left" });
  await page.reload();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByText("Archived", { exact: true }).first()).toBeVisible(); // the customer and its car
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
  await shot("02-customer");

  await page.getByRole("navigation").getByRole("link", { name: "Customers", exact: true }).click();
  await expect(page.getByRole("cell", { name: "Ahmed" })).toHaveCount(0);
  await page.getByLabel("Show archived").check();
  await expect(page.getByRole("row", { name: /Ahmed.*Archived/ })).toBeVisible();
  await page.getByLabel("Show archived").uncheck();

  // Not offered for a new job card either.
  await page.goto("/#/documents/new/jobcard");
  await page.getByRole("button", { name: "Customer", exact: true }).click();
  await page.getByPlaceholder("Search name, phone or plate…").fill("Ahmed");
  await expect(page.getByText("No customers found")).toBeVisible();

  // Restore.
  await page.goto(`/#/customers/${ahmed.id}`);
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);

  // Restoring the customer leaves the car archived: a new job card for Ahmed doesn't offer or choose it.
  await page.goto(`/#/documents/new/jobcard?customerId=${ahmed.id}`);
  const vehicle = page.getByRole("combobox", { name: "Vehicle", exact: true });
  await expect(vehicle).toBeEnabled();
  await expect(vehicle.locator("option", { hasText: "D 22222" })).toHaveCount(0);
  await expect(vehicle).toHaveValue("");
});
