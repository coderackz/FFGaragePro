import { expect, test } from "@playwright/test";
import { menu, pickSupplier, setUpGarage, shooter } from "./flow";

const API = "http://127.0.0.1:4780";

test("a sent purchase order is changed, sent again, moved to another supplier, then locked by its first delivery", async ({ page, request }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("dialog", (d) => void d.accept());
  const shot = shooter(page, "poedit-");
  await page.goto("/");
  await setUpGarage(page);
  const headers = { authorization: `Bearer ${await page.evaluate(() => sessionStorage.getItem("ffgp.token"))}` };
  const api = async (method: "get" | "post" | "patch", path: string, data?: unknown) => {
    const res = await request[method](`${API}${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
    return res.json();
  };
  const gulf = (await api("post", "/api/suppliers", { name: "Gulf Parts", phone: "0501112222" })).supplier;
  await api("post", "/api/suppliers", { name: "Deira Parts", phone: "0503334444" });
  const po = (await api("post", "/api/purchase-orders", { supplierId: gulf.id, lines: [{ partId: null, description: "Brake pads", qty: 2, unitCostFils: 4500 }] })).purchaseOrder;
  const now = async () => (await api("get", `/api/purchase-orders/${po.id}`)).purchaseOrder;

  await page.goto(`/#/purchase-orders/${po.id}`);
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByText("Marked as sent")).toBeVisible();
  const banner = page.getByTestId("changed-since-sent");
  await expect(banner).toHaveCount(0);

  // The quantity changes: the order says so, here and in the list.
  await page.getByLabel("Order quantity").fill("4");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(banner).toContainText("Changed since it was sent. Gulf Parts hasn't been told.");
  await expect(page.getByTestId("po-net")).toContainText("180.00");
  await shot("changed");
  await menu(page, "Purchases");
  await expect(page.getByRole("row", { name: new RegExp(po.number) })).toContainText("Changed");
  await page.getByText(po.number).click();

  // Told by phone: up to date again.
  await banner.getByRole("button", { name: "They've been told" }).click();
  await expect(banner).toHaveCount(0);
  expect(await now()).toMatchObject({ status: "sent", changedSinceSent: false });

  // Another supplier, with a line edit still unsaved when a date changes: neither is lost.
  await page.getByLabel("Order quantity").fill("5");
  await page.getByLabel("Expected date").fill("2030-01-15");
  await expect(page.getByLabel("Order quantity")).toHaveValue("5");
  await pickSupplier(page, "Supplier", "Deira Parts");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Now with Deira Parts. Tell Gulf Parts their order is off.")).toBeVisible();
  await expect(banner).toContainText("Deira Parts hasn't been told.");
  expect(await now()).toMatchObject({ supplier: { name: "Deira Parts" }, expectedDate: "2030-01-15", lines: [{ qty: 5 }] });
  await banner.getByRole("button", { name: "Send to vendor" }).click();
  await expect(page.getByRole("dialog", { name: `Send ${po.number} to Deira Parts` })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

  // The first delivery locks it.
  await page.getByRole("button", { name: "Receive delivery" }).click();
  const receive = page.getByRole("dialog", { name: /Receive delivery/ });
  await receive.getByLabel("Received quantity").fill("1");
  await receive.getByRole("checkbox", { name: "One-off, not kept in stock" }).check();
  await receive.getByRole("button", { name: "Record delivery" }).click();
  await expect(receive).toHaveCount(0);
  await expect(page.getByLabel("Order quantity")).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  await expect(page.getByText("1 / 5")).toBeVisible();
  await shot("locked");
  expect(problems).toEqual([]);
});
