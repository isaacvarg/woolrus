import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { withSettings, withSettingsLock } from "./support/settings-lock";

// Settings → Pick groups (SPEC-picking A2): an admin adds, edits, reorders and deletes a group,
// and renames the catch-all. Groups are global: tests hold the settings lock while they change
// them, and name their own groups with a tag so `afterAll` can remove them after a timeout.

const db = createDb();
const tags: string[] = [];

test.afterAll(async () => {
  const prefixes = tags.splice(0);
  if (prefixes.length > 0) {
    await db.pickGroup.deleteMany({
      where: { OR: prefixes.map((tag) => ({ name: { startsWith: tag } })) },
    });
  }
});

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const groupNames = (page: Page) =>
  page.getByTestId("pick-group-row").locator("p.font-medium").allTextContents();

test("an admin adds, edits, reorders and deletes a pick group", async ({ page }) => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  await signInAs(page, ["ADMIN"]);
  await withSettingsLock(() => addEditMoveDelete(page, tag));
});

async function addEditMoveDelete(page: Page, tag: string) {
  await page.goto("/settings");
  await page.getByRole("link", { name: /Pick groups/ }).click();
  await expect(page.getByRole("heading", { name: "Pick groups", level: 1 })).toBeVisible();

  // Add: a name and one "Name contains" filter.
  await page.getByRole("button", { name: "Add group" }).click();
  let dialog = page.getByRole("dialog", { name: "Add group" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(tag);
  await dialog.getByRole("textbox", { name: "Filter 1 text" }).fill("Mitten");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Group “${tag}” added`)).toBeVisible();
  const row = page.getByTestId("pick-group-row").filter({ hasText: tag });
  await expect(row.getByRole("listitem")).toHaveText(["Name contains Mitten"]);
  expect((await groupNames(page)).at(-1)).toBe(tag);

  // Edit: rename and add a "SKU contains" filter.
  const renamed = `${tag} Mittens`;
  await row.getByRole("button", { name: `Edit group “${tag}”` }).click();
  dialog = page.getByRole("dialog", { name: `Edit group “${tag}”` });
  await dialog.getByRole("textbox", { name: "Name" }).fill(renamed);
  await dialog.getByRole("button", { name: "Add filter" }).click();
  await dialog.getByRole("button", { name: /Filter 2 type/ }).click();
  await page.getByRole("option", { name: "SKU contains" }).click();
  await dialog.getByRole("textbox", { name: "Filter 2 text" }).fill("-MIT");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Group “${renamed}” saved`)).toBeVisible();
  const edited = page.getByTestId("pick-group-row").filter({ hasText: renamed });
  await expect(edited.getByRole("listitem")).toHaveText([
    "Name contains Mitten",
    "SKU contains -MIT",
  ]);

  // Reorder: up one place.
  const before = await groupNames(page);
  await edited.getByRole("button", { name: `Move “${renamed}” up` }).click();
  await expect
    .poll(() => groupNames(page))
    .toEqual([...before.slice(0, -2), renamed, before.at(-2)]);

  // Delete.
  await edited.getByRole("button", { name: `Delete group “${renamed}”` }).click();
  await page
    .getByRole("dialog", { name: `Delete group “${renamed}”` })
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(toasts(page).getByText(`Group “${renamed}” deleted`)).toBeVisible();
  await expect(page.getByTestId("pick-group-row").filter({ hasText: renamed })).toHaveCount(0);
}

test("an admin renames the catch-all and lets orders join several groups", async ({ page }) => {
  await signInAs(page, ["ADMIN"]);
  await withSettings({ pickGroupCatchAllName: null, pickGroupsAllowMultiple: false }, async () => {
    await page.goto("/settings/pick-groups");
    const catchAll = page.getByRole("region", { name: "Catch-all" });
    const name = catchAll.getByRole("textbox", { name: "Catch-all name" });
    await expect(name).toHaveAttribute("placeholder", "Everything else");

    await name.fill("Leftovers");
    await catchAll.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText("Catch-all name saved")).toBeVisible();

    const several = catchAll.getByRole("switch", { name: "An order can be in several groups" });
    await expect(several).not.toBeChecked();
    await several.click({ force: true });
    await expect(several).toBeChecked();

    await page.reload();
    await expect(name).toHaveValue("Leftovers");
    await expect(several).toBeChecked();
    expect(await db.settings.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
      pickGroupCatchAllName: "Leftovers",
      pickGroupsAllowMultiple: true,
    });
  });
});
