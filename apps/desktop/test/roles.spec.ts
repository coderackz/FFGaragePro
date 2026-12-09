import { expect, test, type Page } from "@playwright/test";
import { OWNER, setUpGarage, shooter } from "./flow";

const MAYA = { name: "Maya Desk", username: "maya", password: "maya-pass-1" };
const nav = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true }).click();
const area = (scope: Pick<Page, "getByRole">, label: string) => scope.getByRole("radiogroup", { name: label });

test.describe.serial("roles", () => {
  test("owner makes a role, gives it to a user, and the user sees only what it allows", async ({ page }) => {
    page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
    page.on("dialog", (d) => void d.accept());
    const shot = shooter(page, "roles-");
    await page.goto("/");
    await setUpGarage(page);

    await nav(page, "Settings");
    await page.getByTestId("tile-users").click();
    await page.getByRole("tab", { name: "Roles" }).click();
    const owner = page.getByRole("row", { name: /Owner/ });
    await expect(owner).toContainText("Everything — can't be changed");
    await expect(owner.getByRole("button")).toHaveCount(0);
    await shot("01-roles");

    // A new role: Customers View, Customer payments Edit, Issue invoices.
    await page.getByRole("button", { name: "New role" }).click();
    const editor = page.getByRole("dialog", { name: "New role" });
    await editor.getByLabel("Name", { exact: true }).fill("Front desk");
    await area(editor, "Customers & vehicles").getByLabel("View").check();
    await area(editor, "Customer payments").getByLabel("Edit").check();
    await expect(area(editor, "Invoices & credit notes").getByLabel("No access")).toBeChecked();
    await editor.getByLabel("Issue invoices").check();
    // Ticking a right lifts its area at once.
    await expect(area(editor, "Invoices & credit notes").getByLabel("View")).toBeChecked();
    await shot("02-editor");
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("row", { name: /Front desk/ })).toBeVisible();

    // Copy opens the editor prefilled.
    await page.getByRole("row", { name: /Front desk/ }).getByRole("button", { name: "Copy" }).click();
    await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toHaveValue("Copy of Front desk");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    // A user with it; the help line sums up the role.
    await page.getByRole("tab", { name: "Users" }).click();
    await page.getByRole("button", { name: "Add user" }).click();
    const dlg = page.getByRole("dialog", { name: "Add user" });
    await dlg.getByLabel("Name", { exact: true }).fill(MAYA.name);
    await dlg.getByLabel("Username").fill(MAYA.username);
    await dlg.getByLabel("Role").selectOption({ label: "Front desk" });
    await expect(dlg).toContainText("Customers & vehicles: View · Invoices & credit notes: View · Customer payments: Edit");
    await dlg.getByLabel("Password", { exact: true }).fill(MAYA.password);
    await dlg.getByLabel("Confirm password").fill(MAYA.password);
    await dlg.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("row", { name: /maya/ })).toContainText("Front desk");

    // The role can't be deleted while maya holds it.
    await page.getByRole("tab", { name: "Roles" }).click();
    const row = page.getByRole("row", { name: /Front desk/ });
    await expect(row).toContainText("1");
    await expect(row.getByRole("button", { name: "Delete" })).toBeDisabled();

    // Maya.
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Username").fill(MAYA.username);
    await page.getByLabel("Password").fill(MAYA.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    const menu = page.getByRole("navigation");
    for (const name of ["Customers", "Vehicles", "Receipts", "Invoices", "Credit Notes"]) await expect(menu.getByRole("link", { name, exact: true })).toBeVisible();
    for (const name of ["Books", "Settings"]) await expect(menu.getByRole("link", { name, exact: true })).toHaveCount(0);
    await page.goto("/#/books");
    await expect(page.getByText("You don't have access to this — ask the Owner")).toBeVisible();

    // Owner again: give maya another role, then the empty role goes.
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Username").fill(OWNER.username);
    await page.getByLabel("Password").fill(OWNER.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.goto("/#/settings/users");
    await page.getByRole("row", { name: /maya/ }).click();
    await page.getByRole("dialog").getByLabel("Role").selectOption({ label: "Cashier" });
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByRole("tab", { name: "Roles" }).click();
    await page.getByRole("row", { name: /Front desk/ }).getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("row", { name: /Front desk/ })).toHaveCount(0);
  });
});
