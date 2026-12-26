import { expect, test, type Page } from "@playwright/test";
import { setUpGarage, shooter, menu } from "./flow";

// Books like Zoho: bills, expenses, payments made and manual journals created, changed, voided and deleted.
const API = "http://127.0.0.1:4780";
const nav = (page: Page, name: string) => menu(page, name);
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** A row of the list (it has a tick box), not a line in the details beside it. */
const listRow = (page: Page, name: RegExp) => page.getByRole("row", { name }).filter({ has: page.getByRole("checkbox") });
const more = async (page: Page, item: string) => {
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: item }).click();
};

test("bills, expenses, payments made and journals are changed like Zoho", async ({ page, request }) => {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  page.on("dialog", (d) => void d.accept());
  const shot = shooter(page, "booksedit-");
  await page.goto("/");
  await setUpGarage(page);
  await nav(page, "Settings");
  await page.getByTestId("tile-books").click();
  await page.getByLabel("Books start date").fill(addDays(today(), -30));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  const headers = { authorization: `Bearer ${await token(page)}` };
  await request.post(`${API}/api/suppliers`, { headers, data: { name: "Al Quoz Properties", termsDays: 30 } });

  // A bill saved as a draft, then opened, then its amount changed.
  await nav(page, "Bills");
  await page.getByRole("button", { name: "New bill" }).click();
  await page.getByLabel("Supplier", { exact: true }).selectOption({ label: "Al Quoz Properties" });
  await page.getByLabel("Supplier's invoice number").fill("AQP-100");
  await page.getByLabel("Account, line 1").selectOption({ label: "6010 Rent" });
  await page.getByLabel("Description, line 1").fill("Workshop rent, December");
  await page.getByLabel("Net, line 1").fill("1000");
  await page.getByRole("button", { name: "Save as draft" }).click();
  await expect(page.getByTestId("detail-title")).toContainText("AQP-100");
  await expect(page.getByRole("row", { name: /AQP-100/ })).toContainText("Draft");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Save as open" }).click();
  await expect(page.getByRole("row", { name: /AQP-100/ })).toContainText("Open");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Net, line 1").fill("1200");
  await expect(page.getByTestId("bill-total")).toHaveText("AED 1,260.00");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("bill-balance")).toHaveText("Balance due AED 1,260.00");
  await shot("01-bill");

  // Paid from its details; then voiding is refused while the payment is on it.
  await page.getByRole("button", { name: "Record payment" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Pay AED 1,260.00$/ }).click();
  await expect(page.getByRole("row", { name: /AQP-100/ })).toContainText("Paid");
  await more(page, "Void");
  await page.getByRole("dialog").getByLabel("Why").fill("Wrong supplier");
  await page.getByRole("dialog").getByRole("button", { name: "Void bill" }).click();
  await expect(page.getByText("Remove the payments first")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Keep it" }).click();

  // The payment deleted from Payments made: the bill is owed again, and can be voided.
  await nav(page, "Payments made");
  // The Bills list has an Al Quoz Properties row too: wait for the new page, or a slow render lets the click land on the
  // old bill row, which deselects it and sends the page back to Bills.
  await expect(page.getByRole("heading", { level: 1, name: "Payments made" })).toBeVisible();
  await page.getByRole("row", { name: /Al Quoz Properties/ }).click();
  await expect(page.getByRole("textbox", { name: "Paid to AQP-100" })).toBeVisible();
  await shot("02-payment");
  await more(page, "Delete");
  await page.getByRole("dialog").getByRole("button", { name: "Delete payment" }).click();
  await expect(page.getByText("Payment deleted")).toBeVisible();
  await expect(page.getByRole("row", { name: /Al Quoz Properties/ })).toHaveCount(0);
  await nav(page, "Bills");
  await page.getByRole("row", { name: /AQP-100/ }).click();
  await more(page, "Void");
  await page.getByRole("dialog").getByLabel("Why").fill("Wrong supplier");
  await page.getByRole("dialog").getByRole("button", { name: "Void bill" }).click();
  await expect(page.getByRole("row", { name: /AQP-100/ })).toContainText("Void");

  // An itemised expense: saved, changed, deleted.
  await nav(page, "Expenses");
  await page.getByRole("button", { name: "New expense" }).click();
  await page.getByLabel("Paid from").selectOption({ label: "1000 Cash on hand" });
  await page.getByLabel("Itemise").check();
  await page.getByLabel("Account, line 1").selectOption({ label: "6040 Fuel" });
  await page.getByLabel("Description, line 1").fill("Diesel for the recovery truck");
  await page.getByLabel("Net, line 1").fill("100");
  await page.getByLabel("Account, line 2").selectOption({ label: "6060 Office and admin" });
  await page.getByLabel("Description, line 2").fill("Printer paper");
  await page.getByLabel("Net, line 2").fill("20");
  await expect(page.getByTestId("expense-total")).toHaveText("AED 126.00");
  await page.getByRole("button", { name: "Save expense" }).click();
  await expect(page.getByTestId("detail-title")).toHaveText(/^EX-\d+/);
  await expect(listRow(page, /Diesel for the recovery truck/)).toContainText("126.00");
  // Clone opens a copy to check, not saved until Save: leaving it adds nothing.
  await more(page, "Clone");
  await expect(page.getByRole("heading", { name: "New expense" })).toBeVisible();
  await expect(page.getByLabel("Description, line 2")).toHaveValue("Printer paper");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(listRow(page, /Diesel for the recovery truck/)).toHaveCount(1);
  await listRow(page, /Diesel for the recovery truck/).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Net, line 2").fill("40");
  await page.getByRole("button", { name: "Save expense" }).click();
  await expect(listRow(page, /Diesel for the recovery truck/)).toContainText("147.00");
  await shot("03-expense");
  await more(page, "Delete");
  await page.getByRole("dialog").getByRole("button", { name: "Delete expense" }).click();
  await expect(listRow(page, /Diesel for the recovery truck/)).toHaveCount(0);

  // Two expenses deleted at once.
  const cash = (await (await request.get(`${API}/api/money-accounts`, { headers })).json()).accounts.find((a: { code: string }) => a.code === "1000");
  const fuel = (await (await request.get(`${API}/api/books/accounts`, { headers })).json()).accounts.find((a: { code: string }) => a.code === "6040");
  for (const what of ["Car wash", "Parking"]) {
    expect((await request.post(`${API}/api/expenses`, { headers, data: {
      date: today(), paidFromAccountId: cash.id, lines: [{ accountId: fuel.id, description: what, netFils: 1000, vat: "none" }],
    } })).status()).toBe(200);
  }
  await page.reload();
  await listRow(page, /Car wash/).getByRole("checkbox").check();
  await listRow(page, /Parking/).getByRole("checkbox").check();
  await expect(page.getByTestId("bulk-bar")).toContainText("2 selected");
  await page.getByTestId("bulk-bar").getByRole("button", { name: "Delete" }).click();
  await expect(listRow(page, /Car wash|Parking/)).toHaveCount(0);

  // A manual journal published, then changed: the ledger shows it once; Show edit history shows the pair too.
  await nav(page, "Books");
  await page.getByRole("link", { name: /Journals/ }).click();
  await page.getByRole("button", { name: "New journal" }).click();
  await page.getByLabel("Narration").fill("Compressor service");
  await page.getByLabel("Account, line 1").selectOption({ label: "6050 Repairs and maintenance" });
  await page.getByLabel("Debit, line 1").fill("300");
  await page.getByLabel("Account, line 2").selectOption({ label: "1000 Cash on hand" });
  await page.getByLabel("Credit, line 2").fill("300");
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByTestId("detail-title")).toHaveText(/^MJ-\d+/);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Debit, line 1").fill("350");
  await page.getByLabel("Credit, line 2").fill("350");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("detail-title")).toHaveText(/^MJ-\d+/);
  await expect(page.getByRole("row", { name: /6050 Repairs and maintenance 350.00/ })).toBeVisible();
  await shot("04-journal");

  const repairs = (await (await request.get(`${API}/api/books/accounts`, { headers })).json()).accounts.find((a: { code: string }) => a.code === "6050");
  await page.goto(`/#/books/ledger?accountId=${repairs.id}&from=${addDays(today(), -1)}&to=${today()}`);
  const entries = page.locator("tbody tr").filter({ hasNotText: "Opening balance" });
  await expect(entries).toHaveCount(1);
  await expect(page.getByTestId("totals")).toContainText("350.00");
  // The tick lives in the address (like the dates), so it flips once the page has moved there.
  await page.getByLabel("Show edit history").click();
  await expect(page.getByLabel("Show edit history")).toBeChecked();
  await expect(entries).toHaveCount(3);
  await expect(page.getByTestId("totals")).toContainText("350.00");
  await shot("05-ledger-history");
});
