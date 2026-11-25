import { expect, type Page, test } from "@playwright/test";
import { pushToWoo } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { fakeStoreFor } from "./support/shipping";

// Picked up (SPEC-freight, #246): an Admin marks a booked freight order picked up on the Freight
// board. It becomes Completed, and only then is WooCommerce told. CI starts no worker, so the
// woo.push job is run here by `pushToWoo` with a fake store. Each test makes its own zone; zones and
// carriers are archived after, never deleted.

const db = createDb();
const zoneIds: string[] = [];
const carrierIds: string[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
  await db.freightCarrier.updateMany({
    where: { id: { in: carrierIds } },
    data: { archivedAt: new Date() },
  });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };
const tag = () => crypto.randomUUID().slice(0, 8);

/** A Ready order on one pallet in a new freight zone, booked with a new carrier. */
async function bookedOrder() {
  const zone = await db.zone.create({
    data: {
      name: `E2E Freight ${tag()}`,
      position: 100,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  const carrier = await db.freightCarrier.create({
    data: {
      name: `E2E Carrier ${tag()}`,
      trackingUrl: "https://track.example.test/?pro={bol}",
    },
  });
  carrierIds.push(carrier.id);
  const order = await createOrder({ zoneId: zone.id, status: "READY" });
  await db.package.create({
    data: {
      orderId: order.id,
      number: 1,
      kind: "PALLET",
      lengthIn: 48,
      widthIn: 40,
      heightIn: 50,
      weightOz: 12_800,
    },
  });
  await db.freightBooking.create({
    data: {
      orderId: order.id,
      currency: "USD",
      status: "BOOKED",
      carrierId: carrier.id,
      costCents: 42_500,
      bolNumber: "BOL-104233",
      bookedAt: new Date(),
    },
  });
  return { zone, carrier, order };
}

async function openDialog(page: Page, zoneId: string, orderNumber: string) {
  await page.goto(`/z/${zoneId}/freight`, slowRender);
  await page.getByRole("button", { name: `Open order ${orderNumber}` }).click(slowRender);
  return page.getByRole("dialog", { name: `Freight for order ${orderNumber}` });
}

test("an Admin marks a booked order picked up, and only then is Woo told", async ({ page }) => {
  test.setTimeout(90_000);
  const { zone, carrier, order } = await bookedOrder();
  await signInAs(page, ["ADMIN"]);

  const dialog = await openDialog(page, zone.id, order.number);
  await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
  await expect(dialog).toContainText("WooCommerce is told right away");
  // Nothing has reached Woo or moved before the confirmation.
  expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
    status: "READY",
    wooPushStatus: "NOT_NEEDED",
  });
  await dialog.getByRole("button", { name: "Mark picked up" }).click();
  await expect(dialog).toBeHidden(slowRender);
  await expect(page.getByText(`Order ${order.number} is picked up and Completed.`)).toBeVisible();

  // Off the board, into the last week's pickups.
  await expect(page.getByRole("table", { name: "Freight board" })).toHaveCount(0);
  await page.getByText(/Recently picked up/).click();
  await expect(page.getByRole("table", { name: "Recently picked up" })).toContainText(
    `#${order.number}`,
  );
  expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
    status: "COMPLETED",
    wooPushStatus: "PENDING",
  });
  expect(await db.freightBooking.findUniqueOrThrow({ where: { orderId: order.id } })).toMatchObject(
    { status: "PICKED_UP" },
  );

  // The worker's woo.push (fake store): the BOL as tracking, then Completed.
  const { store, wooId } = await fakeStoreFor(order.id);
  expect(await pushToWoo(db, store, { orderId: order.id })).toEqual({ outcome: "succeeded" });
  expect((await store.getOrder(wooId))?.status).toBe("completed");
  const notes = store.notesOf(wooId).map((n) => n.note);
  expect(notes.join("\n")).toContain(`${carrier.name}, BOL BOL-104233`);
  expect(notes.join("\n")).toContain("https://track.example.test/?pro=BOL-104233");
});

test("a Scheduler can book but gets no Picked up", async ({ page }) => {
  const { zone, order } = await bookedOrder();
  const user = await signInAs(page, ["SCHEDULER"]);
  await db.userZone.create({ data: { userId: user.id, zoneId: zone.id } });

  const dialog = await openDialog(page, zone.id, order.number);
  await expect(dialog.getByRole("button", { name: "Save booking" })).toBeVisible(slowRender);
  await expect(dialog.getByRole("button", { name: "Picked up" })).toHaveCount(0);
});
