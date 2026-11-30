import { expect, type Page, test } from "@playwright/test";
import { forceStatus, repack, systemActor } from "@woolrus/core";
import { createDb, type WorkflowStatus } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { openNav } from "./support/nav";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// The Freight board (SPEC-freight, #244, re-quote #245): a freight zone's packed orders wait there for the
// Scheduler, who books each with a carrier, cost and BOL. Each test makes its own zone, so the
// desktop and tablet runs never share a board. Zones and carriers are never deleted: they're
// archived after.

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

async function freightZone() {
  const zone = await db.zone.create({
    data: {
      name: `E2E Freight ${tag()}`,
      position: 100,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  return zone;
}

async function carrier() {
  const row = await db.freightCarrier.create({ data: { name: `E2E Carrier ${tag()}` } });
  carrierIds.push(row.id);
  return row;
}

/** A freight order with two pallets, and a needs-quote booking once it is Ready. */
async function packedOrder(zoneId: string, status: WorkflowStatus = "READY") {
  const order = await createOrder({ zoneId, status });
  await db.package.createMany({
    data: [
      {
        orderId: order.id,
        number: 1,
        kind: "PALLET",
        lengthIn: 48,
        widthIn: 40,
        heightIn: 50,
        weightOz: 12_800,
      },
      {
        orderId: order.id,
        number: 2,
        kind: "PALLET",
        lengthIn: 48,
        widthIn: 40,
        heightIn: 30,
        weightOz: 4_008,
      },
    ],
  });
  if (status === "READY") {
    await db.freightBooking.create({ data: { orderId: order.id, currency: "USD" } });
  }
  return order;
}

/** A Scheduler who works in the zone, on its Freight board. */
async function openBoard(
  page: Page,
  zoneId: string,
  roles: ("SCHEDULER" | "QA")[] = ["SCHEDULER"],
) {
  const user = await signInAs(page, roles);
  await db.userZone.create({ data: { userId: user.id, zoneId } });
  await page.goto(`/z/${zoneId}/freight`, slowRender);
  await expect(page.getByRole("heading", { name: "Freight board", level: 1 })).toBeVisible(
    slowRender,
  );
  return user;
}

const board = (page: Page) => page.getByRole("table", { name: "Freight board" });
const badge = (page: Page) => page.getByTestId("freight-needs-quote");

test("a Scheduler books a packed freight order from the board", async ({ page }) => {
  test.setTimeout(90_000);
  const zone = await freightZone();
  const dds = await carrier();
  const order = await packedOrder(zone.id);
  // Still in QA: not on the board yet.
  const inQa = await packedOrder(zone.id, "QA");

  await openBoard(page, zone.id);
  const rows = board(page).getByTestId("freight-row");
  await expect(rows).toHaveCount(1, slowRender);
  await expect(rows.first()).toContainText(`#${order.number}`);
  await expect(rows.first()).toContainText("Needs quote");
  await expect(rows.first()).toContainText("2 pallets");
  await expect(rows.first()).toContainText("1,050.5 lb");
  await expect(board(page)).not.toContainText(`#${inQa.number}`);
  await openNav(page);
  await expect(badge(page)).toHaveText("1", slowRender);

  await page.getByRole("button", { name: `Open order ${order.number}` }).click();
  const dialog = page.getByRole("dialog", { name: `Freight for order ${order.number}` });
  await expect(dialog.getByTestId("booking-pallets")).toContainText(
    "Pallet 1: 48 × 40 × 50 in, 800 lb",
    slowRender,
  );
  await expect(dialog.getByRole("link", { name: "Print invoice" })).toHaveAttribute(
    "href",
    `/print/orders/${order.id}/invoice?print=1`,
  );

  await dialog.getByRole("button", { name: /Carrier/ }).click();
  await page.getByRole("option", { name: dds.name }).click();
  await dialog.getByLabel("Cost (USD)").fill("425");
  await dialog.getByLabel("BOL number").fill("BOL-104233");
  await dialog.getByLabel("Pickup date (optional)").fill("2026-12-01");
  await dialog.getByLabel("Quote reference (optional)").fill("Q-77");
  await dialog.getByRole("button", { name: "Book" }).click();
  await expect(dialog).toBeHidden(slowRender);

  await expect(rows.first()).toContainText("Booked");
  await expect(rows.first()).toContainText("BOL-104233");
  await expect(rows.first()).toContainText("$425.00");
  await expect(rows.first()).toContainText(dds.name);
  await openNav(page);
  await expect(badge(page)).toHaveText("0");
  await expect
    .poll(async () => db.freightBooking.findUniqueOrThrow({ where: { orderId: order.id } }))
    .toMatchObject({ status: "BOOKED", costCents: 42_500, bolNumber: "BOL-104233" });
});

test("the board and its badge update live when an order finishes packing", async ({ page }) => {
  const zone = await freightZone();
  await packedOrder(zone.id);
  await openBoard(page, zone.id);
  await openNav(page);
  await expect(badge(page)).toHaveText("1", slowRender);

  // Another station finishes one: its booking and order event arrive with no reload.
  const next = await packedOrder(zone.id);
  await db.$executeRaw`SELECT pg_notify('order_changed', ${JSON.stringify({ id: next.id, status: "READY" })})`;
  await expect(badge(page)).toHaveText("2", slowRender);
  await expect(board(page).getByTestId("freight-row")).toHaveCount(2);
});

test("a booked order whose packing reopens comes back first as Re-quote needed", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const zone = await freightZone();
  const dds = await carrier();
  const waiting = await packedOrder(zone.id);
  const booked = await packedOrder(zone.id);
  await db.freightBooking.update({
    where: { orderId: booked.id },
    data: {
      status: "BOOKED",
      carrierId: dds.id,
      costCents: 42_500,
      bolNumber: "BOL-245",
      bookedAt: new Date(),
    },
  });
  // Its paperwork is printed: the invoice and both placards.
  const printedAt = new Date("2026-11-20T18:00:00Z");
  await db.freightPaperwork.create({
    data: { orderId: booked.id, invoicePrintedAt: printedAt, updatedAt: printedAt },
  });
  await db.package.updateMany({
    where: { orderId: booked.id },
    data: { placardPrintedAt: printedAt },
  });

  await openBoard(page, zone.id);
  const rows = board(page).getByTestId("freight-row");
  await expect(rows).toHaveCount(2, slowRender);
  await expect(rows.nth(0)).toContainText(`#${waiting.number}`);
  await expect(rows.nth(0)).toContainText("Not printed");
  await expect(rows.nth(1)).toContainText(`#${booked.number}`);
  await expect(rows.nth(1)).toContainText("Booked");
  await expect(rows.nth(1)).toContainText("Nov 20, 2026");
  await openNav(page);
  await expect(badge(page)).toHaveText("1", slowRender);

  // A repack elsewhere, then packing done again: its order events reach the board with no reload.
  const packing = await db.$transaction((tx) =>
    repack(tx, systemActor, {
      orderId: booked.id,
      expectedVersion: booked.version,
      reason: "pallet broke",
    }),
  );
  await forceStatus(db, systemActor, {
    orderId: booked.id,
    expectedVersion: packing.version,
    to: "READY",
    reason: "repacked",
  });

  await expect(rows.nth(0)).toContainText(`#${booked.number}`, slowRender);
  await expect(rows.nth(0)).toContainText("Re-quote needed");
  // The old booking stays as a starting point.
  await expect(rows.nth(0)).toContainText("BOL-245");
  await expect(rows.nth(0)).toContainText(dds.name);
  await expect(badge(page)).toHaveText("2");
});

test("someone without freight.book gets no board", async ({ page }) => {
  const zone = await freightZone();
  await signInAs(page, ["QA"]).then((user) =>
    db.userZone.create({ data: { userId: user.id, zoneId: zone.id } }),
  );
  await page.goto(`/z/${zone.id}/freight`, slowRender);
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission to do that." }),
  ).toBeVisible(slowRender);
  await openNav(page);
  await expect(page.getByRole("link", { name: "Freight board" })).toHaveCount(0);
});
