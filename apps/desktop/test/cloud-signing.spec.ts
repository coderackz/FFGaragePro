import { expect, test } from "@playwright/test";
import { setUpGarage, shooter } from "./flow";

test("the client signs the estimate's link on a phone; the garage sees it signed and the job card approved", async ({ page, browser }) => {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  const shot = shooter(page, "signing-");
  await page.goto("/admin.html");
  await page.getByLabel("Username").fill("fleetfix");
  await page.getByLabel("Password").fill("admin-pass-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "New garage" }).click();
  await page.getByLabel("Garage name").fill("Sharjah Auto Works");
  await page.getByLabel("Garage ID").fill("sharjah-auto");
  await page.getByRole("button", { name: "Create garage" }).click();
  const setupCode = /Setup code: ([A-Z0-9]{8})/.exec((await page.getByTestId("welcome").textContent()) ?? "")?.[1];
  await page.goto("/");
  await page.getByLabel("Garage ID").fill("sharjah-auto");
  await page.getByRole("button", { name: "Continue" }).click();
  await setUpGarage(page, shot, { setupCode });

  const headers = { authorization: `Bearer ${await page.evaluate(() => sessionStorage.getItem("ffgp.token"))}`, "x-ffgp-garage": "sharjah-auto" };
  const api = async (method: "get" | "post" | "put", path: string, data?: unknown) => (await (await page.request[method](path, { headers, data })).json());
  const { customer } = await api("post", "/api/customers", { name: "Ahmed Ali", phone: "0501112222" });
  const labour = (description: string, unitPriceFils: number) => ({ kind: "labour", description, qty: 1, unitPriceFils, discountPct: 0 });
  const { document: jc } = await api("post", "/api/documents", { type: "jobcard", customerId: customer.id, lines: [labour("Brake pads fitting", 0), labour("AC re-gas", 0)] });
  const { document: est } = await api("post", `/api/documents/${jc.id}/estimate`, {});
  await api("put", `/api/documents/${est.id}/lines`, { lines: [labour("Brake pads fitting", 15000), labour("AC re-gas", 20000)] });

  await page.goto(`/#/documents/${est.id}`);
  await page.getByRole("button", { name: "Signing link" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Make link" }).click();
  const url = await dialog.getByLabel("Signing link").inputValue();
  expect(url).toMatch(/^http:\/\/localhost:4791\/sign\/sharjah-auto\/[A-Za-z0-9_-]{43}$/);
  await shot("link");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("signing-link")).toContainText("Waiting for the client");

  // The client, on a phone, with nothing signed in.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  phone.on("pageerror", (e) => console.log("PHONE PAGEERROR", e.message));
  await phone.goto(url);
  await expect(phone.getByRole("heading", { name: `Estimate ${est.number}` })).toBeVisible();
  await expect(phone.getByText("Al Quoz Auto Care")).toBeVisible(); // the name set up in the garage
  await expect(phone.getByTestId("approved-total")).toHaveText("AED 367.50");
  await phone.getByLabel("Approve: AC re-gas").uncheck();
  await expect(phone.getByTestId("approved-total")).toHaveText("AED 157.50");
  await expect(phone.getByLabel("Your name")).toHaveValue("Ahmed Ali");
  const approve = phone.getByRole("button", { name: "Approve" });
  await expect(approve).toBeDisabled();
  const pad = await phone.getByLabel("Signature").boundingBox();
  await phone.mouse.move(pad!.x + 30, pad!.y + 100);
  await phone.mouse.down();
  for (let i = 1; i <= 12; i++) await phone.mouse.move(pad!.x + 30 + i * 20, pad!.y + 100 + (i % 2 ? -30 : 30));
  await phone.mouse.up();
  await phone.getByText("I approve the work ticked above").click();
  await shooter(phone, "signing-")("phone");
  await approve.click();
  await expect(phone.getByTestId("signed")).toContainText("Approved — thank you");
  await expect(phone.getByTestId("signed")).toContainText("Signed by Ahmed Ali");
  await shooter(phone, "signing-")("phone-signed");
  // Opening the link again shows it signed, read-only.
  await phone.reload();
  await expect(phone.getByTestId("signed")).toBeVisible();
  await expect(phone.getByRole("button", { name: "Approve" })).toHaveCount(0);

  // The garage sees the signed approval and the job card approved with the brakes only.
  await page.reload();
  await expect(page.getByTestId("approval")).toContainText("Signed online · Ahmed Ali");
  await expect(page.getByRole("img", { name: "Signature of Ahmed Ali" })).toBeVisible();
  await shot("signed");
  const job = (await api("get", `/api/documents/${jc.id}`)).document;
  expect(job.status).toBe("approved");
  expect(job.lines.map((l: { description: string }) => l.description)).toEqual(["Brake pads fitting"]);

  // A wrong or made-up link.
  await phone.goto("/sign/sharjah-auto/not-a-real-link-0000000000000000");
  await expect(phone.getByText("Can't open this link")).toBeVisible();
});
