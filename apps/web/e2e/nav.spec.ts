import { expect, test } from "@playwright/test";
import { signInAs } from "./support/auth";
import { openConfigs, openNav } from "./support/nav";

test("a nav link click closes the tablet drawer so the new page takes clicks", async ({ page }) => {
  await signInAs(page, ["ADMIN"]);
  await page.goto("/orders");

  // On desktop the nav is always open and there is no menu button.
  const menu = page.getByLabel("Open menu");
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("navigation").getByRole("link", { name: "Configs" }).click();

  await expect(page).toHaveURL(/\/configs$/);
  await expect(page.locator("#nav")).not.toBeChecked();
  // A trial click fails if anything, such as the drawer overlay, would intercept it.
  await page
    .getByRole("heading", { name: "Configs", level: 1 })
    .click({ trial: true, timeout: 2_000 });
});

test("the app name leads home; tools sit under a heading, configs behind one link", async ({
  page,
}) => {
  await signInAs(page, ["ADMIN"]);
  await page.goto("/boxes");
  await openNav(page);
  const nav = page.getByRole("navigation");
  await expect(nav.getByText("Tools", { exact: true })).toBeVisible();
  const lastLink = nav.getByRole("link", { name: "Configs", exact: true });
  await expect(lastLink).toBeVisible();
  // Sync status sits at the bottom, below every link, and is itself the link to the Sync page.
  const sync = nav.getByRole("status");
  await expect(sync).toBeVisible();
  expect((await sync.boundingBox())?.y).toBeGreaterThan((await lastLink.boundingBox())?.y ?? 0);

  await nav.getByRole("link", { name: "Woolrus" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible();
});

test("a picker's nav shows only the links a picker may open", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  await page.goto("/");
  await openNav(page);
  const nav = page.getByRole("navigation");
  // Lot lookup is open to everyone with order.read, so Tools shows; Users is admin-only.
  await expect(nav.getByText("Tools", { exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Lot lookup" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Configs" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Boxes" })).toHaveCount(0);
  await openConfigs(page);
  await expect(page.getByRole("link", { name: "Boxes", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Users", exact: true })).toHaveCount(0);
});
