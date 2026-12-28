import { execFileSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { menu, pickSupplier, setUpGarage, shooter } from "./flow";

const API = "http://127.0.0.1:4780";
const CASH = "00000000-0000-4000-8000-0000000a1000";
const today = () => new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
const addDays = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** All the text and numbers in a downloaded Excel file. */
async function excel(page: Page): Promise<string> {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Excel", exact: true }).click()]);
  expect(file.suggestedFilename()).toMatch(/\.xlsx$/);
  return execFileSync("unzip", ["-p", (await file.path())!, "xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"]).toString();
}

test("lists that search, total and export, and a supplier paid bill by bill", async ({ page, request }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  const shot = shooter(page, "lists-");
  await page.goto("/");
  await setUpGarage(page);
  const headers = { authorization: `Bearer ${await page.evaluate(() => sessionStorage.getItem("ffgp.token"))}` };
  const api = async (method: "get" | "post" | "patch", path: string, data?: unknown) => {
    const res = await request[method](`${API}${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
    return res.json();
  };
  const supplier = (await api("post", "/api/suppliers", { name: "Al Futtaim Parts", phone: "+971 4 222 3333", termsDays: 30 })).supplier;
  await api("post", "/api/suppliers", { name: "Deira Tyres" });
  const fleet = (await api("post", "/api/customers", { name: "Fleet Co", phone: "0507654321" })).customer;
  for (const [plate, vin] of [["DXB A 1", "JTDBR32E720000001"], ["DXB B 2", "JTDBR32E720000002"], ["DXB K 48213", "WDB9634031L000003"]])
    await api("post", "/api/vehicles", { customerId: fleet.id, plate, vin });
  await api("post", "/api/customers", { name: "Nobody Yet" });

  // Suppliers: found by phone.
  await menu(page, "Suppliers");
  await page.getByPlaceholder("Search name, phone, email or TRN").fill("042223333");
  await expect(page.getByRole("row", { name: /Al Futtaim Parts/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /Deira Tyres/ })).toHaveCount(0);

  // Pay a supplier bill by bill: two bills and a delivery owed.
  const account = (await api("get", "/api/books/accounts")).accounts.find((a: { code: string }) => a.code === "6010");
  for (const [no, netFils] of [["AF-1", 100000], ["AF-2", 50000], ["AF-3", 20000]] as const)
    await api("post", "/api/bills", { supplierId: supplier.id, supplierInvoiceNo: no, billDate: addDays(no === "AF-1" ? -20 : -10), status: "posted", lines: [{ accountId: account.id, description: "Parts", netFils, vat: "none" }] });
  await page.goto(`/#/suppliers/${supplier.id}`);
  await page.getByRole("button", { name: "Pay supplier" }).click();
  const pay = page.getByRole("dialog");
  await expect(pay.getByLabel("Pay AF-2")).not.toBeChecked();
  await expect(pay.getByRole("button", { name: "Pay AED 0.00" })).toBeDisabled();
  await pay.getByLabel("Pay AF-2").check();
  await pay.getByLabel("Amount for AF-3").fill("150");
  await expect(pay.getByLabel("Amount", { exact: true })).toHaveValue("650.00");
  // More than the ticked: an advance. Less: refused.
  await pay.getByLabel("Amount", { exact: true }).fill("700");
  await expect(pay.getByTestId("split-note")).toContainText("AED 50.00 isn't put against anything");
  await pay.getByLabel("Amount", { exact: true }).fill("600");
  await expect(pay.getByTestId("split-note")).toContainText("more than the payment");
  await expect(pay.getByRole("button", { name: /^Pay AED/ })).toBeDisabled();
  await pay.getByLabel("Amount", { exact: true }).fill("650");
  await pay.getByLabel("How").selectOption("cash");
  await shot("01-pay");
  await pay.getByRole("button", { name: "Pay AED 650.00" }).click();
  await expect(page.getByTestId("supplier-balance")).toHaveText("AED 1,050.00");
  const owed = (await api("get", `/api/suppliers/${supplier.id}/open-items`)).items.map((i: { number: string; owedFils: number }) => [i.number, i.owedFils]);
  expect(owed).toEqual([["AF-1", 100000], ["AF-3", 5000]]);
  // One amount, oldest first.
  await page.getByRole("button", { name: "Pay supplier" }).click();
  await pay.getByLabel("Amount", { exact: true }).fill("1020");
  await pay.getByRole("button", { name: "Pay oldest first" }).click();
  await expect(pay.getByLabel("Amount for AF-1")).toHaveValue("1000.00");
  await expect(pay.getByLabel("Amount for AF-3")).toHaveValue("20.00");
  await pay.getByRole("button", { name: "Cancel" }).click();

  // Bills: what the list comes to, and its Excel file.
  await menu(page, "Bills");
  await expect(page.getByTestId("list-total")).toContainText("3 bills");
  await expect(page.getByTestId("list-total")).toContainText("AED 1,700.00");
  await expect(page.getByTestId("list-total")).toContainText("Still owed AED 1,050.00");
  await page.getByLabel("From").fill(addDays(-12));
  await expect(page.getByTestId("list-total")).toContainText("2 bills");
  const bills = await excel(page);
  expect(bills).toContain("AF-2");
  expect(bills).not.toContain("AF-1<");
  expect(bills).toContain("<v>700</v>");
  await shot("02-bills");
  await menu(page, "Payments made");
  await expect(page.getByTestId("list-total")).toContainText("1 payment");

  // Purchase orders: the supplier is typed, a cancelled one is out of the way until asked for.
  await page.goto("/#/purchase-orders/new");
  await pickSupplier(page, "Supplier", "Al Futtaim Parts");
  const line = { description: "Filter", qty: 1, unitCostFils: 1000 };
  const kept = (await api("post", "/api/purchase-orders", { supplierId: supplier.id, lines: [line] })).purchaseOrder;
  const gone = (await api("post", "/api/purchase-orders", { supplierId: supplier.id, lines: [line] })).purchaseOrder;
  await api("patch", `/api/purchase-orders/${gone.id}`, { status: "cancelled" });
  await menu(page, "Purchases");
  await expect(page.getByRole("row", { name: new RegExp(kept.number) })).toBeVisible();
  await expect(page.getByRole("row", { name: new RegExp(gone.number) })).toHaveCount(0);
  await page.getByLabel("Show cancelled").check();
  await expect(page.getByRole("row", { name: new RegExp(gone.number) })).toBeVisible();
  await expect(page.getByTestId("list-total")).toContainText("1 purchase order");
  await pickSupplier(page, "Supplier filter", "Deira Tyres");
  await expect(page.getByText("No purchase orders")).toBeVisible();
  await shot("03-orders");

  // An estimate: a number nobody has goes in Phone; the car is found by its plate without spaces.
  await page.goto("/#/documents/new/estimate");
  await page.getByText("Choose customer…").click();
  const search = page.getByPlaceholder("Search name, phone, plate or VIN…");
  await search.fill("0551112222");
  await page.getByRole("button", { name: /New customer/ }).click();
  await expect(page.getByRole("dialog").getByLabel("Phone")).toHaveValue(/55 ?111 ?2222/);
  await expect(page.getByRole("dialog").getByLabel("Name")).toHaveValue("");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.getByText("Choose customer…").click();
  await search.fill("K48213");
  await page.getByRole("button", { name: /Fleet Co.*DXB K 48213/ }).click();
  await expect(page.getByLabel("Vehicle").locator("option:checked")).toContainText("DXB K 48213");

  // Estimates in the order of their dates, the backdated one last, and only the days chosen.
  const work = { kind: "labour", description: "Work", qty: 1, unitPriceFils: 10000, discountPct: 0 };
  const late = (await api("post", "/api/documents", { type: "estimate", customerId: fleet.id, lines: [work], docDate: today() })).document;
  const early = (await api("post", "/api/documents", { type: "estimate", customerId: fleet.id, lines: [work], docDate: addDays(-9) })).document;
  await menu(page, "Estimates");
  const rows = page.locator("tbody tr");
  await expect(rows.first()).toContainText(late.number);
  await expect(rows.last()).toContainText(early.number);
  await page.getByLabel("To", { exact: true }).fill(addDays(-1));
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId("list-total")).toContainText("1 estimate");
  expect(await excel(page)).toContain(early.number);
  await shot("04-estimates");

  // Deleting from the lists: with no history it goes; a customer with any is archived.
  await menu(page, "Vehicles");
  await page.getByRole("button", { name: "Delete DXB A 1" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("row", { name: /DXB A 1\b/ })).toHaveCount(0);
  await menu(page, "Customers");
  await page.getByRole("button", { name: "Delete Nobody Yet" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("row", { name: /Nobody Yet/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Delete Fleet Co" }).click();
  await expect(page.getByRole("dialog")).toContainText("Fleet Co has history, so they can't be deleted.");
  await shot("05-archive");

  // Receipts: dates and the total.
  await api("post", "/api/receipts", { customerId: fleet.id, amountFils: 25000, method: "cash" });
  await page.keyboard.press("Escape");
  await menu(page, "Receipts");
  await expect(page.getByTestId("list-total")).toContainText("1 receipt");
  await expect(page.getByTestId("list-total")).toContainText("AED 250.00");
  await api("post", "/api/expenses", { date: today(), accountId: account.id, description: "Fuel", netFils: 3000, vat: "none", paidFromAccountId: CASH });
  await menu(page, "Expenses");
  await expect(page.getByTestId("list-total")).toContainText("AED 30.00");
  expect(problems).toEqual([]);
});
