import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import en from "@woolrus/i18n/messages/en.json" with { type: "json" };
import { signInAs } from "./support/auth";
import { openNav } from "./support/nav";
import {
  chooseOrderAction,
  createOrder,
  deleteCreatedOrders,
  openOrderMenu,
} from "./support/orders";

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

// #233: each zone is its own area on the tablet. Staff see only their zones' queues; a user with
// more than one zone gets a switcher; the nav follows the zone's stage order.

/** The queue links in the nav, in order: just their names, without counts. */
async function queueLinks(page: Page): Promise<string[]> {
  const names = ["Pending", "Picking", "Packing", "QA", "Ready", "On Hold"];
  // Text content, not inner text: on the tablet the nav is a closed drawer.
  const links = await page.locator(".drawer-side a").allTextContents();
  return links
    .map((text) => text.replace(/\s*(\d+|…)\s*$/, "").trim())
    .filter((text) => names.includes(text));
}

test("a Standard-only picker never sees another zone's orders in their queues", async ({
  page,
}) => {
  const tag = tagged();
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  const parcel = await createOrder({ customerName: `${tag} parcel` });
  const pallet = await createOrder({ customerName: `${tag} pallet`, zoneId: freight.id });
  const standard = await db.zone.findFirstOrThrow({ where: { isDefault: true } });
  await signInAs(page, ["PICKER"]);

  // The old URL opens Pending in their zone.
  await page.goto("/queue/pending");
  await expect(page).toHaveURL(`/z/${standard.id}/queue/pending`, slowRender);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await expect(page.getByRole("row", { name: new RegExp(parcel.number) })).toBeVisible();
  await expect(page.getByRole("row", { name: new RegExp(pallet.number) })).toHaveCount(0);
  // One zone: no switcher.
  await openNav(page);
  await expect(page.getByRole("navigation", { name: "Zone" })).toHaveCount(0);

  // The other zone's area isn't theirs, but the order page still shows the order.
  const response = await page.goto(`/z/${freight.id}/queue/pending`);
  expect(response?.status()).toBe(404);
  await page.goto(`/orders/${pallet.id}`);
  await expect(page.getByTestId("order-zone")).toHaveText(`${tag} Freight`, slowRender);
});

test("a picker with two zones switches between them and works the freight zone's queues", async ({
  page,
}) => {
  const tag = tagged();
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  const pallet = await createOrder({ customerName: `${tag} pallet`, zoneId: freight.id });
  const picker = await signInAs(page, ["PICKER"]);
  await db.userZone.create({ data: { userId: picker.id, zoneId: freight.id } });

  await page.goto("/queue/pending");
  await expect(page.getByRole("heading", { name: "Pending" })).toBeVisible(slowRender);
  expect(await queueLinks(page)).toEqual([
    "Pending",
    "Picking",
    "Packing",
    "QA",
    "Ready",
    "On Hold",
  ]);

  await openNav(page);
  const switcher = page.getByRole("navigation", { name: "Zone" });
  await switcher.getByRole("link", { name: `${tag} Freight` }).click();
  await expect(page).toHaveURL(`/z/${freight.id}/queue/pending`, slowRender);
  // The current zone is marked (found by CSS: on the tablet the drawer has closed again).
  await expect(
    page.locator('.drawer-side a[aria-current="true"]', { hasText: `${tag} Freight` }),
  ).toHaveCount(1);
  // Freight: QA before Packing, and no Ready.
  expect(await queueLinks(page)).toEqual(["Pending", "Picking", "QA", "Packing", "On Hold"]);

  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await page
    .getByRole("row", { name: new RegExp(pallet.number) })
    .getByRole("button", { name: "Begin Picking" })
    .click();
  await expect(page).toHaveURL(`/z/${freight.id}/pick/${pallet.id}`, slowRender);

  // The zone is remembered: the old queue URL now opens Freight's.
  await page.goto("/queue/picking");
  await expect(page).toHaveURL(`/z/${freight.id}/queue/picking`, slowRender);

  // The dashboard's queue tiles count the chosen zone.
  await page.goto("/");
  const filter = page.getByTestId("dashboard-zone-filter");
  await expect(filter.getByRole("radio", { name: `${tag} Freight` })).toBeChecked(slowRender);
  await expect(page.getByRole("link", { name: /^Ready/ })).toHaveCount(0);
  await filter.getByRole("radio", { name: "Standard" }).click();
  await expect(page.getByRole("main").getByRole("link", { name: /^Ready/ })).toBeVisible();
});

test("an admin sets a user's zones on the users page", async ({ page }) => {
  const tag = tagged();
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  const email = `e2e-zones-${crypto.randomUUID()}@example.test`;
  const standard = await db.zone.findFirstOrThrow({ where: { isDefault: true } });
  const user = await db.user.create({
    data: {
      name: `${tag} Picker`,
      email,
      emailVerified: true,
      roles: ["PICKER"],
      zones: { create: [{ zoneId: standard.id }] },
    },
  });
  await signInAs(page, ["ADMIN"]);
  await page.goto("/users");
  await page.getByRole("searchbox", { name: "Search users" }).fill(tag, slowRender);
  await page.getByRole("button", { name: `Actions for ${tag} Picker` }).click(slowRender);
  await page.getByRole("menuitem", { name: "Edit zones" }).click();
  const dialog = page.getByRole("dialog", { name: `Zones for ${tag} Picker` });
  await expect(dialog.getByRole("checkbox", { name: "Standard" })).toBeChecked();
  // The label holds the tick mark too, so it's found by its checkbox.
  const toggle = (name: string) =>
    dialog.locator("label", { has: page.getByRole("checkbox", { name, exact: true }) }).click();
  await toggle(`${tag} Freight`);
  await toggle("Standard");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);

  await expect
    .poll(async () =>
      (await db.userZone.findMany({ where: { userId: user.id } })).map((z) => z.zoneId),
    )
    .toEqual([freight.id]);
});

// #237: an Admin moves an order to another zone from the order page. It leaves Standard's
// queues and appears in the new zone's, on the first stage it hasn't done.
test("an admin moves an order to a freight zone from the order page", async ({ page }) => {
  const tag = tagged();
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  const order = await createOrder({ customerName: `${tag} pallet` });
  const standard = await db.zone.findFirstOrThrow({ where: { isDefault: true } });
  await signInAs(page, ["ADMIN"]);

  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-zone")).toHaveText("Standard", slowRender);
  await chooseOrderAction(page, "Move to zone");
  const dialog = page.getByRole("dialog", { name: "Move to zone" });
  await dialog.getByText(`${tag} Freight`, { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Reason" }).fill("customer asked for a pallet");
  await dialog.getByRole("button", { name: "Move to zone" }).click();

  await expect(
    toasts(page).getByText(`Order ${order.number} moved to ${tag} Freight, in Pending.`),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("order-zone")).toHaveText(`${tag} Freight`);
  expect(
    await db.order.findUniqueOrThrow({ where: { id: order.id }, select: { zoneSource: true } }),
  ).toEqual({ zoneSource: "MANUAL" });

  await page.goto(`/z/${freight.id}/queue/pending`);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await expect(page.getByRole("row", { name: new RegExp(order.number) })).toBeVisible(slowRender);
  await page.goto(`/z/${standard.id}/queue/pending`);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await expect(page.getByRole("heading", { name: "Pending" })).toBeVisible(slowRender);
  await expect(page.getByRole("row", { name: new RegExp(order.number) })).toHaveCount(0);
});

test("only an admin is offered Move to zone", async ({ page }) => {
  const order = await createOrder({ customerName: "Move to zone check" });
  await signInAs(page, ["PICKER", "PACKER", "QA"]);
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-zone")).toHaveText("Standard", slowRender);
  await openOrderMenu(page);
  await expect(page.getByRole("menuitem", { name: "Move to zone" })).toHaveCount(0);
});
