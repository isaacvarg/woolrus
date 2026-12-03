import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { withSettings, withSettingsLock } from "./support/settings-lock";
import { inZone } from "./support/zones";

// Settings → Pick groups (SPEC-picking A2): an admin adds, edits, reorders and deletes a group,
// and renames the catch-all. Groups are global: tests hold the settings lock while they change
// them, and name their own groups with a tag so `afterAll` can remove them after a timeout.
//
// Then the Pending queue's Groups view (criterion 28). The "Samples" group (name contains "Sample")
// is shared by every test, so the queue tests also hold the settings lock, and their orders sit
// just below the suggestions tests' top priority: ahead of the demo orders, without starting a
// suggestion card ahead of theirs.

const db = createDb();
const tags: string[] = [];

/**
 * The dev seed's groups. CI doesn't seed, so the spec adds any that are missing and leaves them,
 * as the seed would: the desktop and tablet projects share them. Names are unique ignoring case,
 * so a project that loses the race skips the duplicate.
 */
const SHARED_GROUPS = [
  { name: "Samples", filters: [{ type: "nameContains", value: "Sample" }] },
  { name: "Pails", filters: [{ type: "nameContains", value: "Pail" }] },
];

test.beforeAll(async () => {
  for (const group of SHARED_GROUPS) {
    const { _max } = await db.pickGroup.aggregate({ _max: { position: true } });
    await db.pickGroup.createMany({
      data: [{ ...group, position: (_max.position ?? 0) + 1 }],
      skipDuplicates: true,
    });
  }
});

test.afterEach(deleteCreatedOrders);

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

const PRIORITY = 1_999_999_998;

/**
 * Pending orders oldest first, above the demo orders. Each is one line of this name, or a list of
 * line names for an order with several.
 */
async function pendingOrders(lineNames: (string | string[])[]) {
  const orders = [];
  for (const [index, names] of lineNames.entries()) {
    const [lineName, ...extraLines] = typeof names === "string" ? [names] : names;
    orders.push(
      await createOrder({
        lineName,
        extraLines,
        sku: `E2E-GRP-${crypto.randomUUID()}`,
        priority: PRIORITY,
        orderedAt: new Date(2000, 0, 3, 0, index),
      }),
    );
  }
  return orders;
}

const viewSwitch = (page: Page) => page.getByRole("radiogroup", { name: "Pending view" });
const groupCard = (page: Page, name: string) => page.getByRole("article", { name, exact: true });
const queueRow = (page: Page, number: string) =>
  page.getByRole("row").filter({ has: page.getByRole("link", { name: `#${number}` }) });

test("a picker works the Pending queue by group", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  await withSettings({ pickBatchMaxOrders: 3 }, async () => {
    const samples = await pendingOrders([
      "E2E Sample card A",
      "E2E Sample card B",
      "E2E Sample card C",
      "E2E Sample card D",
    ]);
    const [plain] = await pendingOrders(["E2E Mitten"]);
    await page.goto("/queue/pending");
    await expect(page).toHaveURL(inZone("/queue/pending"));

    // The switch starts on Suggested batches; Groups is kept across a reload.
    await expect(viewSwitch(page).getByRole("radio", { name: "Suggested batches" })).toBeChecked();
    await viewSwitch(page).getByRole("radio", { name: "Groups" }).click();
    const card = groupCard(page, "Samples");
    await expect(card).toBeVisible();
    await expect(groupCard(page, "Pails")).toBeVisible();
    await expect(groupCard(page, "Everything else")).toBeVisible();
    await page.reload();
    await expect(viewSwitch(page).getByRole("radio", { name: "Groups" })).toBeChecked();
    await expect(card).toContainText("Pick these takes 3");

    // Tapping the card filters the queue to its orders; Show all clears it.
    await card.getByText(/orders · /).click();
    const showing = page.getByRole("status").filter({ hasText: "Showing Samples" });
    await expect(showing).toBeVisible();
    for (const order of samples) await expect(queueRow(page, order.number)).toBeVisible();
    await expect(queueRow(page, plain?.number as string)).toHaveCount(0);
    await showing.getByRole("button", { name: "Show all" }).click();
    await expect(showing).toHaveCount(0);
    await expect(queueRow(page, plain?.number as string)).toBeVisible();

    // Pick these takes the group's batch: its first three orders, in queue order.
    await card.getByRole("button", { name: "Pick these" }).click();
    await expect(page).toHaveURL(/\/pick\/batch\/[0-9a-f-]+$/);
    for (const [index, order] of samples.slice(0, 3).entries()) {
      await expect(page.getByTestId(`slot-${index + 1}`)).toContainText(`#${order.number}`);
    }
    await expect(page.getByTestId("slot-4")).toHaveCount(0);
  });
});

test("an order shows in each group it matches once several groups are on", async ({ page }) => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  await signInAs(page, ["ADMIN"]);
  await withSettings({ pickGroupCatchAllName: null, pickGroupsAllowMultiple: false }, async () => {
    // An admin adds a group, renames the catch-all and turns on several groups.
    await page.goto("/settings/pick-groups");
    await page.getByRole("button", { name: "Add group" }).click();
    const dialog = page.getByRole("dialog", { name: "Add group" });
    await dialog.getByRole("textbox", { name: "Name" }).fill(tag);
    await dialog.getByRole("textbox", { name: "Filter 1 text" }).fill(tag);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText(`Group “${tag}” added`)).toBeVisible();
    // The list refetches after the add; the catch-all form is filled once it has settled.
    await expect(page.getByTestId("pick-group-row").filter({ hasText: tag })).toBeVisible();
    const catchAll = page.getByRole("region", { name: "Catch-all" });
    const catchAllName = catchAll.getByRole("textbox", { name: "Catch-all name" });
    await catchAllName.fill(`${tag} rest`);
    await expect(catchAllName).toHaveValue(`${tag} rest`);
    await catchAll.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText("Catch-all name saved")).toBeVisible();
    const several = catchAll.getByRole("switch", { name: "An order can be in several groups" });
    await several.click({ force: true });
    await expect(several).toBeChecked();

    const [order] = await pendingOrders([`Sample ${tag}`]);
    await page.goto("/queue/pending");
    await viewSwitch(page).getByRole("radio", { name: "Groups" }).click();

    // The order is in Samples and in the new group; the catch-all has its new name.
    await expect(groupCard(page, "Samples")).toContainText(`#${order?.number}`);
    await expect(groupCard(page, tag)).toContainText(`#${order?.number}`);
    await expect(groupCard(page, `${tag} rest`)).toBeVisible();
    await expect(groupCard(page, "Everything else")).toHaveCount(0);
  });
});

// SPEC-picking A3, criterion 31: a group set to "Only these items" turns away an order with other
// items, which falls to the catch-all. The test uses a group of its own, so the shared "Pails" group
// other tests read stays as it is, and "tub" lines, which no shared group above it would take first.
test("a group set to only these items leaves out orders with other items", async ({ page }) => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  await signInAs(page, ["ADMIN"]);
  await withSettings({ pickGroupCatchAllName: null, pickGroupsAllowMultiple: false }, async () => {
    await page.goto("/settings/pick-groups");
    await page.getByRole("button", { name: "Add group" }).click();
    let dialog = page.getByRole("dialog", { name: "Add group" });
    await dialog.getByRole("textbox", { name: "Name" }).fill(tag);
    await dialog.getByRole("textbox", { name: "Filter 1 text" }).fill(`${tag} tub`);
    // New groups start on "Any of these items".
    await expect(dialog.getByRole("radio", { name: /^Any of these items/ })).toBeChecked();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText(`Group “${tag}” added`)).toBeVisible();
    const row = page.getByTestId("pick-group-row").filter({ hasText: tag });
    await expect(row.getByRole("listitem")).toHaveText([`Name contains ${tag} tub`]);

    const [tubsOnly, mixed] = await pendingOrders([
      `${tag} tub A`,
      [`${tag} tub B`, `${tag} fragrance oil`],
    ]);
    const card = groupCard(page, tag);
    const catchAll = groupCard(page, "Everything else");
    const openGroups = async () => {
      await page.goto("/queue/pending");
      await viewSwitch(page).getByRole("radio", { name: "Groups" }).click();
    };

    // Any of these items: both orders have a tub.
    await openGroups();
    await expect(card).toContainText(`#${tubsOnly?.number}`);
    await expect(card).toContainText(`#${mixed?.number}`);

    // Only these items: the mixed order goes to the catch-all.
    await page.goto("/settings/pick-groups");
    await row.getByRole("button", { name: `Edit group “${tag}”` }).click();
    dialog = page.getByRole("dialog", { name: `Edit group “${tag}”` });
    // React Aria hides the native input; people click the label. A forced click on the input can
    // land outside the dialog and dismiss it.
    await dialog.getByText("Only these items", { exact: true }).click();
    await expect(dialog.getByRole("radio", { name: /^Only these items/ })).toBeChecked();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText(`Group “${tag}” saved`)).toBeVisible();
    await expect(row.getByRole("listitem")).toHaveText([
      "Only these items",
      `Name contains ${tag} tub`,
    ]);

    await openGroups();
    await expect(card).toContainText(`#${tubsOnly?.number}`);
    await expect(card).not.toContainText(`#${mixed?.number}`);
    await expect(catchAll).toContainText(`#${mixed?.number}`);

    // Back to any: the mixed order returns.
    await page.goto("/settings/pick-groups");
    await row.getByRole("button", { name: `Edit group “${tag}”` }).click();
    dialog = page.getByRole("dialog", { name: `Edit group “${tag}”` });
    await expect(dialog.getByRole("radio", { name: /^Only these items/ })).toBeChecked();
    await dialog.getByText("Any of these items", { exact: true }).click();
    await expect(dialog.getByRole("radio", { name: /^Any of these items/ })).toBeChecked();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(toasts(page).getByText(`Group “${tag}” saved`)).toBeVisible();
    await openGroups();
    await expect(card).toContainText(`#${mixed?.number}`);
  });
});
