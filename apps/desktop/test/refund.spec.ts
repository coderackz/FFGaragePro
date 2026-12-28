import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { menu, OWNER, setUpGarage, shooter, waitSaved } from "./flow";

const API = "http://127.0.0.1:4780";
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("ffgp.token"));
async function apiAs(page: Page, request: APIRequestContext) {
  const headers = { authorization: `Bearer ${await token(page)}` };
  return async (method: "get" | "post" | "put" | "patch", path: string, data?: unknown) => {
    const res = await request[method](`${API}${path}`, { headers, data });
    const body = await res.json();
    if (!res.ok()) throw new Error(`${method.toUpperCase()} ${path}: ${res.status()} ${JSON.stringify(body)}`);
    return body;
  };
}
const LABOUR = { kind: "labour", description: "Diagnosis", qty: 1, unitPriceFils: 10000, discountPct: 0 };

test("cancel a paid invoice: refund, re-issue, credit-note refund, walk-in", async ({ page, request }) => {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  const asked: string[] = [];
  page.on("dialog", (d) => { asked.push(d.message()); void d.accept(); }); // "Issue this tax invoice?"
  const shot = shooter(page, "refund-");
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
  const onHand = async (id: string) => (await api("get", `/api/parts/${id}`)).part.onHand as number;
  const part = (id: string, description: string) => ({ kind: "part", description, qty: 1, unitPriceFils: 3500, discountPct: 0, partId: id });
  const paidInvoice = async (customerId: string, lines: unknown[], method: string) => {
    const { document } = await api("post", "/api/documents", { type: "invoice", customerId, lines });
    await api("post", `/api/documents/${document.id}/issue`, {});
    const full = (await api("get", `/api/documents/${document.id}`)).document;
    await api("post", `/api/documents/${document.id}/payments`, { amountFils: full.totals.grossFils, method });
    return (await api("get", `/api/documents/${document.id}`)).document as { id: string; number: string };
  };
  const dialog = page.getByRole("dialog");

  await test.step("(a) paid by card, cancelled with a cash refund; the voucher prints", async () => {
    const inv = await paidInvoice(customer.id, [LABOUR, part(filter, "Oil filter")], "card"); // AED 141.75
    expect(await onHand(filter)).toBe(4);
    await page.goto(`/#/documents/${inv.id}`);
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    await expect(dialog.getByText("What happens to the AED 141.75 paid?")).toBeVisible();
    await expect(dialog.getByLabel("Refund it now")).toBeChecked();
    await expect(dialog.getByLabel("Keep as credit for Ahmed")).toBeVisible();
    await expect(dialog.getByLabel("Move to a corrected invoice")).toBeVisible();
    await expect(dialog.getByLabel("Refund amount")).toHaveValue("141.75");
    await expect(dialog.getByLabel("Refund method")).toHaveValue("card"); // how it was paid
    await dialog.getByLabel("Refund method").selectOption("cash");
    // A smaller refund leaves the rest as credit (and says so); back to all of it.
    await dialog.getByLabel("Refund amount").fill("100");
    await expect(dialog.getByText("AED 41.75 stays as credit for Ahmed")).toBeVisible();
    await dialog.getByLabel("Refund amount").fill("141.75");
    await expect(dialog.getByText(/stays as credit/)).toHaveCount(0);
    await expect(dialog.getByText("Parts on this invoice")).toBeVisible();
    await expect(dialog.getByText("Back on the shelf")).toBeVisible();
    await expect(dialog.getByLabel("Back on the shelf: Oil filter")).toBeChecked();
    await dialog.getByLabel("Back on the shelf: Oil filter").uncheck(); // fitted on the car
    await dialog.getByLabel("Remark").fill("Customer changed mind");
    await shot("01-cancel-refund");
    await dialog.getByRole("button", { name: "Cancel invoice" }).click();
    await expect(page.getByTestId("cancelled-banner")).toContainText(/credited by CN-/);
    expect(await onHand(filter)).toBe(4); // it stayed on the car

    await page.getByRole("button", { name: "Print voucher" }).click();
    await expect.poll(async () => (await page.locator("iframe").last().getAttribute("srcdoc")) ?? "").toContain("Refund voucher");
    const html = (await page.locator("iframe").last().getAttribute("srcdoc"))!;
    expect(html).toContain("141.75");
    expect(html).toContain("One hundred forty-one dirhams and seventy-five fils only");
    expect(html).toContain("Cash");
    expect(html).toContain("Customer changed mind");
    expect(html).toContain(inv.number);
    expect(html).toContain("Received by");
    await shot("02-cancelled");

    await page.goto(`/#/customers/${customer.id}`);
    await expect(page.getByTestId("account")).toContainText("AED 0.00");
  });

  await test.step("(b) cancel and re-issue; the difference only moves on the shelf", async () => {
    const inv = await paidInvoice(customer.id, [LABOUR, part(filter, "Oil filter"), part(plug, "Spark plug")], "cash"); // AED 178.50
    expect([await onHand(filter), await onHand(plug)]).toEqual([3, 4]);
    await page.goto(`/#/documents/${inv.id}`);
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    await dialog.getByLabel("Move to a corrected invoice").check();
    await expect(dialog.getByText("Parts on this invoice")).toHaveCount(0); // the work was done: nothing goes back
    await dialog.getByLabel("Remark").fill("Date changing");
    await dialog.getByRole("button", { name: "Cancel and re-issue" }).click();
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    await expect(page.getByTestId("held-credit")).toContainText(`AED 178.50 paid on ${inv.number} is held for this invoice`);
    const first = page.url().split("/documents/")[1]!;
    expect([await onHand(filter), await onHand(plug)]).toEqual([3, 4]);
    await shot("03-corrected-draft");
    await page.getByRole("button", { name: "Issue invoice" }).click();
    await expect(page.locator("h1").getByText("Paid", { exact: true })).toBeVisible();
    await expect(page.getByText(/Issuing INV-\d+ will/)).toHaveCount(0); // nothing moves: nothing asked
    expect([await onHand(filter), await onHand(plug)]).toEqual([3, 4]);
    const corrected = (await api("get", `/api/documents/${first}`)).document as { id: string; number: string };
    await page.goto(`/#/documents/${inv.id}`);
    await expect(page.getByRole("link", { name: `Re-issued as ${corrected.number}` })).toBeVisible();

    // Again, and this time the spark plug comes off the bill.
    await page.goto(`/#/documents/${corrected.id}`);
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    await dialog.getByLabel("Move to a corrected invoice").check();
    await dialog.getByLabel("Remark").fill("Spark plug not fitted");
    await dialog.getByRole("button", { name: "Cancel and re-issue" }).click();
    await expect(page.getByRole("link", { name: `Corrects ${corrected.number}` })).toBeVisible();
    const second = page.url().split("/documents/")[1]!;
    const number = (await api("get", `/api/documents/${second}`)).document.number as string;
    await page.getByRole("button", { name: "Remove line" }).nth(2).click();
    await waitSaved(page);
    await page.getByRole("button", { name: "Issue invoice" }).click();
    await expect(dialog.getByRole("heading", { name: `Issuing ${number} will` })).toBeVisible();
    await expect(dialog).toContainText("Put back on the shelf: Spark plug ×1");
    await shot("04-stock-window");
    await dialog.getByRole("button", { name: "Go back" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("h1").getByText("Draft", { exact: true })).toBeVisible();
    expect(await onHand(plug)).toBe(4);

    await page.getByRole("button", { name: "Issue invoice" }).click();
    await dialog.getByRole("button", { name: "Issue", exact: true }).click();
    // The corrected invoice is AED 36.75 smaller than the money held for it.
    await expect(dialog.getByRole("heading", { name: `AED 36.75 is left over from ${corrected.number}` })).toBeVisible();
    await shot("05-left-over");
    await dialog.getByRole("button", { name: "Keep as credit" }).click();
    await expect(page.locator("h1").getByText("Paid", { exact: true })).toBeVisible();
    expect([await onHand(filter), await onHand(plug)]).toEqual([3, 5]);
    await page.goto(`/#/customers/${customer.id}`);
    await expect(page.getByTestId("account")).toContainText("AED 36.75");
  });

  await test.step("(c) a credit note's Refund button refunds it and goes", async () => {
    const inv = await paidInvoice(customer.id, [LABOUR], "cash"); // AED 105.00
    const { document: cn } = await api("post", `/api/documents/${inv.id}/credit-notes`, { reason: "Goodwill" });
    await page.goto(`/#/documents/${cn.id}`);
    await page.getByRole("button", { name: "Refund", exact: true }).click();
    await expect(dialog.getByLabel("Amount")).toHaveValue("105.00");
    await expect(dialog.getByLabel("Reason")).toHaveValue("Goodwill");
    // Never dated before the credit note.
    await expect(dialog.getByLabel("Paid on")).toHaveAttribute("min", cn.docDate);
    const dayBefore = new Date(Date.parse(`${cn.docDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    await dialog.getByLabel("Paid on").fill(dayBefore);
    await expect(dialog.getByText(`A refund can't be dated before ${cn.number}.`)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Refund AED 105.00" })).toBeDisabled();
    await dialog.getByLabel("Paid on").fill(cn.docDate);
    await dialog.getByRole("button", { name: "Refund AED 105.00" }).click();
    await expect(page.getByTestId("refunds")).toContainText(/RCT-\d+/);
    await expect(page.getByTestId("refunds")).toContainText("AED 105.00");
    await expect(page.getByRole("button", { name: "Refund", exact: true })).toHaveCount(0);
    await shot("06-credit-note-refund");
  });

  await test.step("(d) a walk-in customer isn't offered credit", async () => {
    await menu(page, "Customers");
    await page.getByRole("button", { name: "New customer" }).click();
    await page.getByLabel("Full name").fill("Cash ");
    await expect(page.getByLabel("Walk-in (counter) customer")).toBeChecked();
    await page.getByLabel("Full name").fill("Cashew Trading");
    await expect(page.getByLabel("Walk-in (counter) customer")).not.toBeChecked();
    await page.getByLabel("Full name").fill("Cash");
    await page.getByRole("button", { name: "Save customer" }).click();
    await expect(page.getByRole("heading", { name: "Cash" })).toBeVisible();
    const walkInId = page.url().split("/customers/")[1]!;
    expect((await api("get", `/api/customers/${walkInId}`)).customer.walkIn).toBe(true);

    const inv = await paidInvoice(walkInId, [LABOUR], "cash");
    await page.goto(`/#/documents/${inv.id}`);
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    await expect(dialog.getByText("What happens to the AED 105.00 paid?")).toBeVisible();
    await expect(dialog.getByLabel("Refund it now")).toBeChecked();
    await expect(dialog.getByText(/Keep as credit/)).toHaveCount(0);
    await expect(dialog.getByLabel("Refund amount")).toBeDisabled(); // refunded in full
    await dialog.getByLabel("Remark").fill("Wrong car");
    await shot("07-walk-in");
    await dialog.getByRole("button", { name: "Cancel invoice" }).click();
    await expect(page.getByTestId("cancelled-banner")).toContainText(/credited by CN-/);
    await page.goto(`/#/customers/${walkInId}`);
    await expect(page.getByTestId("account")).toContainText("AED 0.00");
  });

  await test.step("(e) a corrected draft made out to another customer says the credit moves first", async () => {
    await api("post", "/api/customers", { name: "Bilal Trading", phone: "0503334444" });
    const inv = await paidInvoice(customer.id, [LABOUR], "cash"); // AED 105.00
    const { correctedId } = await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Billed to the wrong customer", money: "reissue" });
    await page.goto(`/#/documents/${correctedId}`);
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    await page.goto(`/#/customers/${customer.id}`);
    const draftNumber = (await api("get", `/api/documents/${correctedId}`)).document.number as string;
    await expect(page.getByTestId("held-for")).toContainText(`AED 105.00 held for ${draftNumber} (corrected draft)`);
    await page.goto(`/#/documents/${correctedId}`);
    await page.getByRole("button", { name: "Customer", exact: true }).click();
    await page.getByPlaceholder("Search name, phone, plate or VIN…").fill("Bilal");
    await page.getByRole("button", { name: /Bilal Trading/ }).click();
    await waitSaved(page);
    asked.length = 0;
    await page.getByRole("button", { name: "Issue invoice" }).click();
    await expect(page.locator("h1").getByText("Paid", { exact: true })).toBeVisible();
    expect(asked[0]).toMatch(/^AED 105\.00 of credit will move from Ahmed to Bilal Trading\. Issue this tax invoice/);
    await expect(page.getByText("AED 105.00 of credit moved from Ahmed to Bilal Trading")).toBeVisible();
  });

  await test.step("(f) a cancelled invoice without a corrected one is re-issued", async () => {
    const inv = await paidInvoice(customer.id, [LABOUR], "cash");
    await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Wrong date", money: "credit" });
    await page.goto(`/#/documents/${inv.id}`);
    await page.getByRole("button", { name: "Re-issue", exact: true }).click();
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    await expect(page.locator("h1").getByText("Draft", { exact: true })).toBeVisible();
  });

  await test.step("(g) part of a re-issue's difference refunded, the rest stays as credit", async () => {
    const creditBefore = (await api("get", `/api/customers/${customer.id}`)).customer.creditFils as number;
    const extra = { kind: "labour", description: "Wheel alignment", qty: 1, unitPriceFils: 5000, discountPct: 0 };
    const inv = await paidInvoice(customer.id, [LABOUR, extra], "cash"); // AED 157.50
    const { correctedId } = await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Alignment not done", money: "reissue" });
    await page.goto(`/#/documents/${correctedId}`);
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    await page.getByRole("button", { name: "Remove line" }).nth(1).click();
    await waitSaved(page);
    await page.getByRole("button", { name: "Issue invoice" }).click();
    await expect(dialog.getByRole("heading", { name: `AED 52.50 is left over from ${inv.number}` })).toBeVisible();
    await expect(dialog.getByLabel("Refund amount")).toHaveValue("52.50");
    await dialog.getByLabel("Refund amount").fill("20");
    await expect(dialog.getByText("AED 32.50 stays as credit for Ahmed")).toBeVisible();
    await shot("08-left-over-part");
    await dialog.getByRole("button", { name: "Refund it" }).click();
    await expect(page.locator("h1").getByText("Paid", { exact: true })).toBeVisible();
    await expect(page.getByText(/AED 20\.00 refunded \(RCT-\d+\)/)).toBeVisible();
    expect((await api("get", `/api/customers/${customer.id}`)).customer.creditFils).toBe(creditBefore + 3250);
  });

  await test.step("(h) the refund made at the cancel shows on the credit note and the invoice; no second refund", async () => {
    // Ahmed still has credit from earlier steps, so a credit note could offer it as a refund.
    expect((await api("get", `/api/customers/${customer.id}`)).customer.creditFils).toBeGreaterThan(0);
    const inv = await paidInvoice(customer.id, [LABOUR], "card"); // AED 105.00
    const today = new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
    await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Customer declined", money: "refund", refund: { amountFils: 10500, method: "cash", date: today } });
    const cancelled = (await api("get", `/api/documents/${inv.id}`)).document as { cancelledBy: { creditNote: string } };
    await page.goto(`/#/documents/${inv.id}`);
    await expect(page.getByTestId("refunds")).toContainText(/RCT-\d+ · Cash/);
    await expect(page.getByTestId("refunds")).toContainText("AED 105.00");
    await page.getByRole("link", { name: cancelled.cancelledBy.creditNote }).first().click();
    await expect(page.locator("h1")).toContainText(cancelled.cancelledBy.creditNote);
    await expect(page.getByTestId("refunds")).toContainText(/RCT-\d+ · Cash/);
    await expect(page.getByTestId("refunds")).toContainText("AED 105.00");
    await expect(page.getByRole("button", { name: "Refund", exact: true })).toHaveCount(0);
    await page.getByTestId("refunds").getByRole("button", { name: "Voucher" }).click();
    await expect.poll(async () => (await page.locator("iframe").last().getAttribute("srcdoc")) ?? "").toContain("Refund voucher");
    await shot("09-credit-note-cancel-refund");
  });

  await test.step("(i) a cancelled corrected draft: its held money becomes credit, or a walk-in is refunded it", async () => {
    const inv = await paidInvoice(customer.id, [LABOUR], "cash"); // AED 105.00
    const { correctedId } = await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Wrong date", money: "reissue" });
    await page.goto(`/#/documents/${correctedId}`);
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    await expect(dialog.getByTestId("held-note")).toHaveText("AED 105.00 held for it becomes Ahmed's credit.");
    await dialog.getByRole("button", { name: "Keep it" }).click();

    const { customer: walkIn } = await api("post", "/api/customers", { name: "Walk-in", walkIn: true });
    const winv = await paidInvoice(walkIn.id, [LABOUR], "card");
    const walkInDraft = (await api("post", `/api/documents/${winv.id}/cancel`, { remark: "Wrong date", money: "reissue" })).correctedId as string;
    await page.goto(`/#/documents/${walkInDraft}`);
    await expect(page.getByRole("link", { name: `Corrects ${winv.number}` })).toBeVisible();
    await page.getByRole("button", { name: "Cancel invoice", exact: true }).click();
    const held = dialog.getByTestId("held-refund");
    await expect(held).toContainText("AED 105.00 held for it: refund it now");
    await expect(held).toContainText("Walk-in is a walk-in customer: it is refunded, never left as credit.");
    await expect(dialog.getByLabel("Refund amount")).toHaveValue("105.00");
    await expect(dialog.getByLabel("Refund amount")).toBeDisabled();
    await expect(dialog.getByLabel("Refund method")).toHaveValue("card"); // how it was paid
    await dialog.getByLabel("Refund method").selectOption("cash");
    await dialog.getByLabel("Remark").fill("Customer left");
    await shot("10-walk-in-held-refund");
    await dialog.getByRole("button", { name: "Cancel invoice" }).click();
    await expect(page.getByText(/AED 105\.00 refunded \(RCT-\d+\)/)).toBeVisible();
    await expect(page.getByTestId("cancelled-banner")).toBeVisible();
    expect((await api("get", `/api/customers/${walkIn.id}`)).customer).toMatchObject({ balanceFils: 0, creditFils: 0 });
    // The invoice it corrected lists the refund.
    await page.goto(`/#/documents/${winv.id}`);
    await expect(page.getByTestId("refunds")).toContainText(/RCT-\d+ · Cash/);
  });

  await test.step("(h) an advisor moving credit needs Accounts or Admin to approve it on the spot", async () => {
    const SARA = { username: "sara", password: "advisor-pass-1" };
    await api("post", "/api/users", { name: "Sara Advisor", username: SARA.username, role: "advisor", password: SARA.password });
    const { customer: carlo } = await api("post", "/api/customers", { name: "Carlo Fleet", phone: "0505556666" });
    const inv = await paidInvoice(customer.id, [LABOUR], "cash"); // AED 105.00 from Ahmed
    const { correctedId } = await api("post", `/api/documents/${inv.id}/cancel`, { remark: "Billed to the wrong customer", money: "reissue" });
    await api("patch", `/api/documents/${correctedId}`, { customerId: carlo.id });

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Username").fill(SARA.username);
    await page.getByLabel("Password").fill(SARA.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.goto(`/#/documents/${correctedId}`);
    await expect(page.getByRole("link", { name: `Corrects ${inv.number}` })).toBeVisible();
    asked.length = 0;
    await page.getByRole("button", { name: "Issue invoice" }).click();
    const box = page.getByRole("dialog", { name: "Approval" });
    await expect(box).toContainText("Moving AED 105.00 of credit from Ahmed to Carlo Fleet needs someone allowed to move credit.");
    expect(asked[0]).toMatch(/^AED 105\.00 of credit will move from Ahmed to Carlo Fleet\. Needs approval from Accounts or Admin\. Issue this tax invoice/);
    await box.getByLabel("Username").fill(OWNER.username);
    await box.getByLabel("Password").fill(OWNER.password);
    await shot("11-credit-move-approval");
    await box.getByRole("button", { name: "Approve" }).click();
    await expect(page.locator("h1").getByText("Paid", { exact: true })).toBeVisible();
    await expect(page.getByText("AED 105.00 of credit moved from Ahmed to Carlo Fleet")).toBeVisible();
  });
});
