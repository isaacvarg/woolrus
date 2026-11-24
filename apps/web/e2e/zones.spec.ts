import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import en from "@woolrus/i18n/messages/en.json" with { type: "json" };
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Settings → Zones, the order page's zone badge and All Orders' zone column (SPEC-zones, #232).
// Zones are never deleted: each test names its zones with its own tag and archives them after.

const db = createDb();
const tags: string[] = [];
const tagged = () => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  return tag;
};

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({
    where: { OR: tags.map((tag) => ({ name: { startsWith: tag } })), archivedAt: null },
    data: { archivedAt: new Date() },
  });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const zoneRow = (page: Page, name: string) =>
  page.getByRole("table", { name: "Zones" }).getByRole("row", { name: new RegExp(name) });

test("an admin adds, edits and archives a zone in Settings → Zones", async ({ page }) => {
  const tag = tagged();
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/zones");
  await expect(zoneRow(page, "Standard")).toContainText("Default", slowRender);

  await page.getByRole("button", { name: "Add zone" }).click();
  const add = page.getByRole("dialog", { name: "Add zone" });
  await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Freight`);
  await add.getByText("Pick → QA → pack", { exact: true }).click();
  // Carrier labels need QA after packing: the dialog says so and won't save.
  await add.getByText("Carrier labels", { exact: true }).click();
  await expect(add.getByRole("alert")).toContainText("Carrier labels need QA after packing");
  await expect(add.getByRole("button", { name: "Save" })).toBeDisabled();
  await add.getByText("Freight", { exact: true }).click();
  await add.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Zone ${tag} Freight added.`)).toBeVisible();
  await expect(zoneRow(page, tag)).toContainText("Pick → QA → pack");
  await expect(zoneRow(page, tag)).toContainText("Freight");

  await page.getByRole("button", { name: `Edit ${tag} Freight` }).click();
  const edit = page.getByRole("dialog", { name: `Edit ${tag} Freight` });
  await edit.getByRole("textbox", { name: "Name" }).fill(`${tag} Pallets`);
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Zone ${tag} Pallets saved.`)).toBeVisible();

  await page.getByRole("button", { name: `Archive ${tag} Pallets` }).click();
  await page
    .getByRole("dialog", { name: `Archive ${tag} Pallets` })
    .getByRole("button", { name: "Archive" })
    .click();
  await expect(toasts(page).getByText(`Zone ${tag} Pallets archived.`)).toBeVisible();
  await expect(zoneRow(page, tag)).toHaveCount(0);
  await page.getByText("Show archived zones").click();
  await expect(zoneRow(page, tag)).toContainText("Archived");
});

test("a zone with an open order can't be archived", async ({ page }) => {
  const tag = tagged();
  const zone = await db.zone.create({
    data: {
      name: `${tag} Busy`,
      position: 1000,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  await createOrder({ customerName: `${tag} customer`, zoneId: zone.id });
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/zones");
  await expect(zoneRow(page, tag)).toContainText("1", slowRender);

  await page.getByRole("button", { name: `Archive ${tag} Busy` }).click();
  const dialog = page.getByRole("dialog", { name: `Archive ${tag} Busy` });
  await dialog.getByRole("button", { name: "Archive" }).click();
  await expect(dialog.getByRole("alert")).toContainText("This zone has 1 open order");
});

test("the order page and All Orders show each order's zone", async ({ page }) => {
  const tag = tagged();
  const zone = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  const standard = await createOrder({ customerName: `${tag} parcel` });
  await createOrder({ customerName: `${tag} pallet`, zoneId: zone.id });
  await signInAs(page, ["PICKER"]);

  await page.goto(`/orders/${standard.id}`);
  await expect(page.getByTestId("order-zone")).toHaveText("Standard", slowRender);

  await page.goto(`/orders?search=${encodeURIComponent(tag)}`);
  await expect(page.getByRole("columnheader", { name: "Zone" })).toBeVisible(slowRender);
  await expect(page.getByRole("row", { name: new RegExp(`${tag} parcel`) })).toContainText(
    "Standard",
  );
  await expect(page.getByRole("row", { name: new RegExp(`${tag} pallet`) })).toContainText(
    `${tag} Freight`,
  );
});

test("Settings → Zones is for admins only", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  await page.goto("/settings/zones");
  // Next's route announcer is an alert too: match ours by its text.
  await expect(page.getByRole("alert").filter({ hasText: en.errors.forbidden })).toBeVisible(
    slowRender,
  );
  await expect(page.getByRole("table", { name: "Zones" })).toHaveCount(0);
});
