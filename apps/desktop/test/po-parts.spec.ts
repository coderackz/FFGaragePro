import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { setUpGarage, shooter } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "patch", path: string, data?: unknown) => (await (await request[method](`${API}${path}`, { headers, data })).json());
}

test.describe.serial("PO parts reach the catalogue; proforma invoice", () => {
  test("a typed line is added to the catalogue in the Receive dialog, and receiving puts it on the shelf", async ({ page, request }) => {
    page.on("dialog", (d) => void d.accept());
    await page.goto("/");
    await setUpGarage(page);
    const api = await apiAs(page, request);
    const shot = shooter(page, "poparts-");
    const { supplier } = await api("post", "/api/suppliers", { name: "Gulf Parts" });
    const { purchaseOrder: draft } = await api("post", "/api/purchase-orders", {
      supplierId: supplier.id, lines: [{ partId: null, description: "Brake pad front", qty: 2, unitCostFils: 4500 }],
    });
    await api("patch", `/api/purchase-orders/${draft.id}`, { status: "sent" });

    await page.goto(`/#/purchase-orders/${draft.id}`);
    await expect(page.getByRole("button", { name: "Add to catalogue" })).toBeVisible();
    await page.getByRole("button", { name: "Receive delivery" }).click();
    const receive = page.getByRole("dialog", { name: /Receive delivery/ });
    await expect(receive.getByText("Not in the catalogue")).toBeVisible();
    await expect(receive.getByRole("button", { name: "Record delivery" })).toBeDisabled();
    await receive.getByLabel("Received quantity").fill("2");
    await receive.getByRole("button", { name: "Add to catalogue" }).click();
    await shot("did-you-mean");
    await page.getByRole("dialog", { name: "Add to the catalogue" }).getByRole("button", { name: "New part" }).click();
    const form = page.getByRole("dialog", { name: "New part" });
    await expect(form.getByLabel("Name")).toHaveValue("Brake pad front");
    await form.getByLabel("Part number").fill("BP-221");
    await shot("new-part");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(receive.getByText("Not in the catalogue")).toHaveCount(0);
    await expect(receive.getByText("BP-221")).toBeVisible();
    await expect(receive.getByLabel("Received quantity")).toHaveValue("2");
    await shot("receive-linked");
    await receive.getByRole("button", { name: "Record delivery" }).click();
    await expect(receive).toHaveCount(0);
    await expect(page.getByText("· 2 on shelf")).toBeVisible();

    const { parts } = await api("get", "/api/parts?q=BP-221");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ partNo: "BP-221", name: "Brake pad front", onHand: 2 });
  });

  test("One-off records a typed line without a part", async ({ page, request }) => {
    await page.goto("/");
    await page.getByLabel("Username").fill("rashid");
    await page.getByLabel("Password").fill("garage-pass-1");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("navigation")).toBeVisible();
    const api = await apiAs(page, request);
    const { suppliers } = await api("get", "/api/suppliers");
    const { purchaseOrder: po } = await api("post", "/api/purchase-orders", {
      supplierId: suppliers[0].id, lines: [{ partId: null, description: "Sublet: radiator repair", qty: 1, unitCostFils: 20000 }],
    });
    await page.goto(`/#/purchase-orders/${po.id}`);
    await page.getByRole("button", { name: "Receive delivery" }).click();
    const receive = page.getByRole("dialog", { name: /Receive delivery/ });
    const oneOff = receive.getByRole("checkbox", { name: "One-off, not kept in stock" });
    await oneOff.check();
    await expect(receive.getByRole("button", { name: "Record delivery" })).toBeEnabled();
    // Closed and opened again: still one-off.
    await receive.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Receive delivery" }).click();
    await expect(oneOff).toBeChecked();
    await receive.getByRole("button", { name: "Record delivery" }).click();
    await expect(receive).toHaveCount(0);
    const after = (await api("get", `/api/purchase-orders/${po.id}`)).purchaseOrder;
    expect(after.lines[0]).toMatchObject({ partId: null, receivedQty: 1 });
  });

  test("a core deposit typed in the Receive dialog stays when another line is added to the catalogue", async ({ page, request }) => {
    await page.goto("/");
    await page.getByLabel("Username").fill("rashid");
    await page.getByLabel("Password").fill("garage-pass-1");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("navigation")).toBeVisible();
    const api = await apiAs(page, request);
    const { suppliers } = await api("get", "/api/suppliers");
    await api("post", "/api/parts", { partNo: "ALT-1", name: "Alternator (exchange)", stocked: true, sellPriceFils: 90000, coreFils: 15000 });
    await api("post", "/api/parts", { partNo: "BLT-1", name: "Drive belt", stocked: true, sellPriceFils: 9000 });
    const { purchaseOrder: draft } = await api("post", "/api/purchase-orders", {
      supplierId: suppliers[0].id, lines: [{ partId: null, description: "Alternator (exchange)", qty: 1, unitCostFils: 60000 }, { partId: null, description: "Drive belt", qty: 1, unitCostFils: 3000 }],
    });
    await api("patch", `/api/purchase-orders/${draft.id}`, { status: "sent" });
    await page.goto(`/#/purchase-orders/${draft.id}`);
    await page.getByRole("button", { name: "Receive delivery" }).click();
    const receive = page.getByRole("dialog", { name: /Receive delivery/ });
    const pick = page.getByRole("dialog", { name: "Add to the catalogue" });
    await receive.getByRole("button", { name: "Add to catalogue" }).first().click();
    await pick.getByRole("listitem").filter({ hasText: "ALT-1" }).getByRole("button", { name: "Use this" }).click();
    const core = receive.getByLabel("Core deposit for Alternator (exchange)");
    await expect(core).toHaveValue("150.00");
    await core.fill("100");
    await core.blur();
    await receive.getByRole("button", { name: "Add to catalogue" }).first().click();
    await pick.getByRole("listitem").filter({ hasText: "BLT-1" }).getByRole("button", { name: "Use this" }).click();
    await expect(receive.getByText("BLT-1")).toBeVisible();
    await expect(core).toHaveValue("100.00");
  });

  test("a job card prints as a proforma invoice", async ({ page, request }) => {
    await page.goto("/");
    await page.getByLabel("Username").fill("rashid");
    await page.getByLabel("Password").fill("garage-pass-1");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("navigation")).toBeVisible();
    const api = await apiAs(page, request);
    const { customer } = await api("post", "/api/customers", { name: "Ahmed", phone: "0501112222" });
    const { document: job } = await api("post", "/api/documents", {
      type: "jobcard", customerId: customer.id, lines: [{ kind: "labour", description: "Brake service", qty: 1, unitPriceFils: 25000, discountPct: 0 }],
    });
    await page.goto(`/#/documents/${job.id}`);
    await page.getByRole("button", { name: "Proforma" }).click();
    const dialog = page.getByRole("dialog", { name: "Proforma invoice" });
    await expect(dialog.getByText("It isn't a tax invoice")).toBeVisible();
    await dialog.getByRole("button", { name: "Print" }).click();
    await expect(dialog).toHaveCount(0);
    const html = await page.locator("iframe").last().getAttribute("srcdoc");
    expect(html).toContain("PROFORMA INVOICE");
    expect(html).toContain("This is not a tax invoice");
    expect(html).toContain(job.number);
    expect(html).toContain("262.50");
  });
});
