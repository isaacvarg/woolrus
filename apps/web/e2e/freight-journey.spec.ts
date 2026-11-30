import { expect, type Page, test } from "@playwright/test";
import {
  FakeStoreAdapter,
  pushToWoo,
  realOrders,
  type StoreAdapter,
  syncOrders,
  systemActor,
} from "@woolrus/core";
import { createDb, type Prisma } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { withSettingsLock } from "./support/settings-lock";
import { fakeStoreFor } from "./support/shipping";

// The freight journey end to end (SPEC-freight success criterion 11, #251). A zone rule places an
// imported order in a pick → QA → pack freight zone; the crew picks it, QA verifies it and the
// packer builds two pallets. QA prints the placards and invoice. The Scheduler books it with a BOL.
// Packing reopens and a third pallet is added, which brings back Re-quote needed; the Scheduler books it
// again. An Admin marks it picked up, editing the customer note; the woo.push job then completes
// it in the (fake) store with the BOL and the note, and its cost shows in Real orders spend.
//
// The import is store-sync's real `syncOrders` fed by an in-memory store, as in the zones journey,
// and CI starts no worker, so woo.push runs here with a fake store. Each step that depends on a
// global setting pins it under the settings lock for as short a time as it can.

const db = createDb();
const zoneIds: string[] = [];
const carrierIds: string[] = [];
const importedIds: number[] = [];

test.afterAll(async () => {
  await db.order.deleteMany({ where: { wooOrderId: { in: importedIds.splice(0) } } });
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
  await db.freightCarrier.updateMany({
    where: { id: { in: carrierIds } },
    data: { archivedAt: new Date() },
  });
});

// The first visit to a page, and the first call of each procedure, compiles it in dev, which can
// take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

// Far above the demo seed's ids; random because both projects run at once.
const randomWooId = () => 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

/** A store with one new `processing` order shipped by `method`, for `syncOrders` to import. */
function storeWithOrder(customer: string, method: string, sku: string) {
  const wooOrderId = randomWooId();
  const fake = new FakeStoreAdapter();
  const name = { first_name: "E2E", last_name: customer };
  const created = fake.addOrder({
    billing: { ...name, email: "freight@example.test" },
    shipping: {
      ...name,
      address_1: "500 Industrial Blvd",
      city: "Austin",
      state: "TX",
      postcode: "78744",
      country: "US",
    },
    shipping_lines: [{ method_title: method, total: "0.00" }],
    // No product: a line whose product isn't in the catalog, so nothing touches real products.
    lines: [{ id: wooOrderId, product: 0, name: "E2E pail", sku, quantity: 4 }],
  });
  const order = { ...created, id: wooOrderId, number: String(wooOrderId) };
  // The fake numbers orders from 1000, which other imports use: this one gets an id of its own.
  fake.getOrder = async (id) => (id === wooOrderId ? order : null);
  return { store: fake as StoreAdapter, wooOrderId };
}

/** Runs `fn` with these settings, restored after, under the settings lock. Keep `fn` short. */
function withSettings<T>(patch: Prisma.SettingsUpdateInput, fn: () => Promise<T>): Promise<T> {
  return withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    await db.settings.update({ where: { id: 1 }, data: patch });
    try {
      return await fn();
    } finally {
      const restore = Object.fromEntries(
        Object.keys(patch).map((key) => [key, before[key as keyof typeof before]]),
      );
      await db.settings.update({ where: { id: 1 }, data: restore });
    }
  });
}

/** Signs in a fresh user with `role` who works in `zoneId` only. */
async function crew(page: Page, role: "PICKER" | "QA" | "PACKER" | "SCHEDULER", zoneId: string) {
  const user = await signInAs(page, [role]);
  await db.userZone.deleteMany({ where: { userId: user.id } });
  await db.userZone.create({ data: { userId: user.id, zoneId } });
  return user;
}

async function openInQueue(page: Page, path: string, search: string, number: string) {
  await page.goto(path);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(search, slowRender);
  return page.getByRole("row", { name: new RegExp(number) });
}

async function addPallet(page: Page, size: [string, string, string], weightLb: string) {
  await page.getByRole("button", { name: "Add pallet" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a pallet" });
  await dialog.getByLabel("Length").fill(size[0]);
  await dialog.getByLabel("Width").fill(size[1]);
  await dialog.getByLabel("Height").fill(size[2]);
  await dialog.getByLabel("Weight (lb)").fill(weightLb);
  await dialog.getByRole("button", { name: "Add pallet" }).click();
  await expect(dialog).toBeHidden(slowRender);
}

/** Packing's Done with placards not required (another spec may have switched them on). */
async function finishPacking(page: Page, orderId: string) {
  await withSettings({ freightRequirePlacards: false }, async () => {
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect.poll(async () => (await orderRow(orderId)).status, slowRender).toBe("READY");
  });
}

async function openBooking(page: Page, zoneId: string, number: string) {
  await page.goto(`/z/${zoneId}/freight`, slowRender);
  await page.getByRole("button", { name: `Open order ${number}` }).click(slowRender);
  return page.getByRole("dialog", { name: `Freight for order ${number}` });
}

const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const bookingOf = (orderId: string) => db.freightBooking.findUniqueOrThrow({ where: { orderId } });

const TEMPLATE = "Your pallets are on their way. BOL {bol}.";

test("a freight order goes from import to picked up, booked twice, and is completed in Woo", async ({
  page,
}) => {
  // Eight screens' first dev compiles, and the other project's turns on the settings lock.
  test.setTimeout(300_000);
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  const zone = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  const dds = await db.freightCarrier.create({
    data: {
      name: `${tag} DDS Freight`,
      trackingUrl: "https://track.example.test/?pro={bol}",
      noteTemplate: TEMPLATE,
    },
  });
  carrierIds.push(dds.id);

  // Import: this test's own rule (its own shipping method, so it matches nothing else) places it.
  // Not "Freight": the dev seed's rule sends those to its own Freight zone, and it comes first.
  const { store, wooOrderId } = storeWithOrder(
    `${tag} pallets`,
    `${tag} LTL pallet`,
    `${tag.replace(" ", "-")}-PAIL`,
  );
  importedIds.push(wooOrderId);
  const order = await withSettingsLock(async () => {
    const last = await db.zoneRule.aggregate({ _max: { position: true } });
    const rule = await db.zoneRule.create({
      data: {
        name: `${tag} Freight shipping`,
        position: (last._max.position ?? -1) + 1,
        zoneId: zone.id,
        conditions: [{ type: "shippingMethod", contains: `${tag} LTL` }],
      },
    });
    try {
      const run = await syncOrders(db, store, { type: "ORDERS_WEBHOOK", orderIds: [wooOrderId] });
      expect(run).toMatchObject({ status: "SUCCEEDED", imported: 1 });
      const imported = await db.order.findUniqueOrThrow({ where: { wooOrderId } });
      expect(imported).toMatchObject({ status: "PENDING", zoneId: zone.id, zoneSource: "RULE" });
      return imported;
    } finally {
      await db.zoneRule.delete({ where: { id: rule.id } });
    }
  });

  // Pick, then QA (first in this zone) verifies the picked lines.
  await crew(page, "PICKER", zone.id);
  const pending = await openInQueue(page, `/z/${zone.id}/queue/pending`, tag, order.number);
  await pending.getByRole("button", { name: "Begin Picking" }).click(slowRender);
  await expect(page.getByRole("heading", { name: `Pick #${order.number}` })).toBeVisible(
    slowRender,
  );
  await page
    .getByTestId("pick-card")
    .getByRole("button", { name: /^E2E pail/ })
    .click();
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked", slowRender);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(async () => (await orderRow(order.id)).status, slowRender).toBe("QA");

  await crew(page, "QA", zone.id);
  const inQa = await openInQueue(page, `/z/${zone.id}/queue/qa`, tag, order.number);
  await inQa.getByRole("button", { name: "Start QA" }).click(slowRender);
  const line = page.getByTestId("qa-lines").getByTestId("qa-row");
  await line.click(slowRender);
  await expect(line).toHaveAttribute("data-verified", "true", slowRender);
  await page.getByTestId("qa-complete").click();
  await expect.poll(async () => (await orderRow(order.id)).status, slowRender).toBe("PACKING");

  // The packer builds two pallets: one unit on the second, the rest on the first.
  await crew(page, "PACKER", zone.id);
  const inPacking = await openInQueue(page, `/z/${zone.id}/queue/packing`, tag, order.number);
  await inPacking.getByRole("button", { name: "Start packing" }).click(slowRender);
  await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
    slowRender,
  );
  await addPallet(page, ["48", "40", "50"], "600");
  await addPallet(page, ["48", "40", "30"], "180");
  const item = page.getByTestId("pack-item");
  await item.getByRole("button", { name: "Put one E2E pail in the selected package" }).click();
  await expect(item.getByTestId("pack-left")).toHaveText("3 left", slowRender);
  await page.getByRole("button", { name: "Actions for package 1" }).click();
  await page.getByRole("menuitem", { name: "Put everything left here" }).click();
  await expect(item).toHaveCount(0, slowRender);
  await finishPacking(page, order.id);
  expect(await bookingOf(order.id)).toMatchObject({ status: "NEEDS_QUOTE" });

  // QA prints the paperwork together: both placards and the invoice render, and it moves off the list.
  await crew(page, "QA", zone.id);
  await page.context().addInitScript(() => {
    window.print = () => {};
  });
  await withSettings({ freightPrintTogether: true }, async () => {
    await page.goto(`/z/${zone.id}/paperwork`, slowRender);
    const row = page.getByTestId("paperwork-row").filter({ hasText: `Order ${order.number}` });
    await expect(row.getByTestId("paperwork-status")).toContainText(
      "Placards printed: 0 of 2 · Invoice not printed",
      slowRender,
    );
    const popup = page.waitForEvent("popup");
    await row.getByRole("link", { name: "Print paperwork" }).click();
    const print = await popup;
    const placards = print.getByTestId("placard");
    await expect(placards).toHaveCount(2, slowRender);
    await expect(placards.nth(1)).toContainText("Pallet 2 of 2");
    await expect(placards.nth(0).getByTestId("placard-number")).toHaveText(order.number);
    await expect(print.getByTestId("invoice")).toBeVisible(slowRender);
    await expect(print.getByTestId("invoice")).toContainText("E2E pail");
    await expect(row).toHaveCount(0, slowRender);
    await print.close();
  });

  // The Scheduler books DDS with a BOL from the Freight board.
  await crew(page, "SCHEDULER", zone.id);
  let dialog = await openBooking(page, zone.id, order.number);
  await expect(dialog.getByTestId("booking-pallets")).toContainText("Pallet 2", slowRender);
  await dialog.getByRole("button", { name: /Carrier/ }).click(slowRender);
  await page.getByRole("option", { name: dds.name }).click();
  await dialog.getByLabel("Cost (USD)").fill("425");
  await dialog.getByLabel("BOL number").fill("BOL-251-A");
  await dialog.getByRole("button", { name: "Book", exact: true }).click();
  await expect(dialog).toBeHidden(slowRender);
  const rows = page.getByRole("table", { name: "Freight board" }).getByTestId("freight-row");
  const boardRow = rows.filter({ hasText: `#${order.number}` });
  await expect(boardRow).toContainText("Booked", slowRender);
  await expect(boardRow).toContainText("BOL-251-A");
  expect(await bookingOf(order.id)).toMatchObject({
    status: "BOOKED",
    noteDraft: "Your pallets are on their way. BOL BOL-251-A.",
  });

  // An Admin sends it back to Packing from the order page (a freight zone has no Ready queue),
  // and the packer adds a third pallet.
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);
  await page.getByRole("button", { name: "Force status" }).click(slowRender);
  const force = page.getByRole("dialog", { name: "Force status" });
  // React Aria keeps the input visually hidden; people tap the label.
  await force.getByText("Packing", { exact: true }).click();
  await force.getByRole("textbox", { name: "Reason" }).fill("a pallet was too tall for the truck");
  await force.getByRole("button", { name: "Force status" }).click();
  await expect(page.getByTestId("order-status")).toHaveText("Packing", slowRender);
  expect(await bookingOf(order.id)).toMatchObject({ status: "NEEDS_QUOTE", requoteNeeded: true });

  await crew(page, "PACKER", zone.id);
  const repacking = await openInQueue(page, `/z/${zone.id}/queue/packing`, tag, order.number);
  await repacking.getByRole("button", { name: /packing/i }).click(slowRender);
  await expect(page.getByTestId("pack-package")).toHaveCount(2, slowRender);
  await addPallet(page, ["48", "40", "20"], "150");
  // Only the selected pallet is open: select pallet 1 to take a unit off it, then pallet 3.
  const pallet = (n: number) => page.getByRole("button", { name: `Select package ${n}` });
  await pallet(1).click();
  await page.getByRole("button", { name: "Remove items from package 1" }).click(slowRender);
  const takeOut = page.getByRole("dialog", { name: "Remove items from package 1" });
  await takeOut.getByRole("button", { name: "Take one E2E pail out of package 1" }).click();
  await expect(item.getByTestId("pack-left")).toHaveText("1 left", slowRender);
  await takeOut.getByRole("button", { name: "Back" }).click();
  await expect(takeOut).toBeHidden();
  await pallet(3).click();
  await item.getByRole("button", { name: "Put one E2E pail in the selected package" }).click();
  await expect(item).toHaveCount(0, slowRender);
  await finishPacking(page, order.id);
  const pallets = await db.package.findMany({
    where: { orderId: order.id, discardedAt: null },
    orderBy: { number: "asc" },
    select: { kind: true, items: { select: { quantity: true } } },
  });
  expect(pallets.map((p) => [p.kind, p.items.reduce((n, i) => n + i.quantity, 0)])).toEqual([
    ["PALLET", 2],
    ["PALLET", 1],
    ["PALLET", 1],
  ]);

  // Back on the board first as Re-quote needed, with the old booking kept; the Scheduler re-books.
  await crew(page, "SCHEDULER", zone.id);
  await page.goto(`/z/${zone.id}/freight`, slowRender);
  await expect(rows.first()).toContainText(`#${order.number}`, slowRender);
  await expect(rows.first()).toContainText("Re-quote needed");
  await expect(rows.first()).toContainText("BOL-251-A");
  await expect(rows.first()).toContainText("3 pallets");
  dialog = await openBooking(page, zone.id, order.number);
  await expect(dialog.getByLabel("BOL number")).toHaveValue("BOL-251-A", slowRender);
  await dialog.getByLabel("Cost (USD)").fill("510");
  await dialog.getByLabel("BOL number").fill("BOL-251-B");
  await dialog.getByRole("button", { name: "Book", exact: true }).click();
  await expect(dialog).toBeHidden(slowRender);
  await expect(boardRow).toContainText("Booked", slowRender);
  await expect(boardRow).toContainText("BOL-251-B");
  expect(await bookingOf(order.id)).toMatchObject({
    status: "BOOKED",
    requoteNeeded: false,
    costCents: 51_000,
    noteDraft: "Your pallets are on their way. BOL BOL-251-B.",
  });

  // An Admin marks it picked up, editing the note the customer gets.
  const note = "Your pallets are on their way. BOL BOL-251-B. Please call before delivery.";
  await signInAs(page, ["ADMIN"]);
  await withSettings({ freightNoteMode: "ASK" }, async () => {
    dialog = await openBooking(page, zone.id, order.number);
    await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
    const editor = dialog.getByRole("textbox", { name: "Customer note" });
    await expect(editor).toHaveValue("Your pallets are on their way. BOL BOL-251-B.");
    await editor.fill(note);
    await dialog.getByRole("button", { name: "Mark picked up and send" }).click();
    await expect(dialog).toBeHidden(slowRender);
  });
  await expect(page.getByText(`Order ${order.number} is picked up and Completed.`)).toBeVisible();
  expect(await orderRow(order.id)).toMatchObject({ status: "COMPLETED", wooPushStatus: "PENDING" });
  expect(await bookingOf(order.id)).toMatchObject({ status: "PICKED_UP" });

  // The worker's woo.push: the store shows Completed, the BOL and the customer note.
  const woo = await fakeStoreFor(order.id);
  expect(await pushToWoo(db, woo.store, { orderId: order.id })).toEqual({ outcome: "succeeded" });
  expect((await woo.store.getOrder(woo.wooId))?.status).toBe("completed");
  const notes = woo.store.notesOf(woo.wooId);
  expect(notes.map((n) => n.note).join("\n")).toContain(`${dds.name}, BOL BOL-251-B`);
  expect(notes).toContainEqual(expect.objectContaining({ note, customer_note: true }));
  // A replayed job is skipped and posts nothing twice.
  expect(await pushToWoo(db, woo.store, { orderId: order.id })).toEqual({ outcome: "skipped" });
  expect(woo.store.notesOf(woo.wooId)).toHaveLength(notes.length);

  // Its cost counts in Real orders spend, under the carrier, on three pallets.
  const spend = await realOrders(db, systemActor, { carrierId: dds.id });
  expect(spend.byCarrier).toEqual([
    expect.objectContaining({
      carrierId: dds.id,
      freight: true,
      shipments: 1,
      pallets: 3,
      spendCents: 51_000,
    }),
  ]);
});
