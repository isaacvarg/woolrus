import { expect, type Page, test } from "@playwright/test";
import { pushToWoo } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { withSettingsLock } from "./support/settings-lock";
import { fakeStoreFor } from "./support/shipping";

// Picked up (SPEC-freight, #246): an Admin marks a booked freight order picked up on the Freight
// board. It becomes Completed, and only then is WooCommerce told. CI starts no worker, so the
// woo.push job is run here by `pushToWoo` with a fake store. Each test makes its own zone; zones and
// carriers are archived after, never deleted.
//
// The customer note (#247): the draft is edited and sent, or skipped, in the Picked up dialog
// (`ASK`), shown read-only and sent (`AUTO`), or sent early from the order page. Tests that depend
// on the note mode hold the settings lock, since the AUTO test changes it.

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

const TEMPLATE = "Your pallets left today. BOL {bol}.";
const DRAFT = "Your pallets left today. BOL BOL-104233.";

/** Runs `fn` with `Settings.freightNoteMode` set to `mode`, restored after, under the settings lock. */
function withNoteMode(mode: "ASK" | "AUTO", fn: () => Promise<void>) {
  return withSettingsLock(async () => {
    const { freightNoteMode } = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    await db.settings.update({ where: { id: 1 }, data: { freightNoteMode: mode } });
    try {
      await fn();
    } finally {
      await db.settings.update({ where: { id: 1 }, data: { freightNoteMode } });
    }
  });
}

const customerNotes = (orderId: string) =>
  db.note.findMany({ where: { orderId, visibility: "CUSTOMER" } });

/** A Ready order on one pallet in a new freight zone, booked with a new carrier. */
async function bookedOrder({ noteDraft = null as string | null } = {}) {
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
      noteTemplate: noteDraft === null ? null : TEMPLATE,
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
      noteDraft,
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
  // No template on this carrier: no note to send.
  await expect(dialog).toContainText("no customer note is sent");
  await dialog.getByRole("button", { name: "Mark picked up", exact: true }).click();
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

test("ASK: an Admin edits the note and sends it with the pickup", async ({ page }) => {
  test.setTimeout(90_000);
  await withNoteMode("ASK", async () => {
    const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
    await signInAs(page, ["ADMIN"]);

    const dialog = await openDialog(page, zone.id, order.number);
    await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
    const editor = dialog.getByRole("textbox", { name: "Customer note" });
    await expect(editor).toHaveValue(DRAFT);
    await editor.fill(`${DRAFT} Please call before delivery.`);
    await dialog.getByRole("button", { name: "Mark picked up and send" }).click();
    await expect(dialog).toBeHidden(slowRender);

    const [note] = await customerNotes(order.id);
    expect(note?.content).toBe(`${DRAFT} Please call before delivery.`);
    // The worker's woo.push posts it as a customer note before Completed.
    const { store, wooId } = await fakeStoreFor(order.id);
    expect(await pushToWoo(db, store, { orderId: order.id })).toEqual({ outcome: "succeeded" });
    expect(store.notesOf(wooId)).toContainEqual(
      expect.objectContaining({
        note: `${DRAFT} Please call before delivery.`,
        customer_note: true,
      }),
    );
  });
});

test("ASK: without a note, nothing is sent", async ({ page }) => {
  test.setTimeout(90_000);
  await withNoteMode("ASK", async () => {
    const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
    await signInAs(page, ["ADMIN"]);

    const dialog = await openDialog(page, zone.id, order.number);
    await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
    await dialog.getByRole("button", { name: "Mark picked up without a note" }).click();
    await expect(dialog).toBeHidden(slowRender);
    expect(await customerNotes(order.id)).toHaveLength(0);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      "COMPLETED",
    );
  });
});

test("ASK: a note edited before the booking changed warns and resets to the template", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withNoteMode("ASK", async () => {
    const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
    const booking = await db.freightBooking.update({
      where: { orderId: order.id },
      data: { noteDraft: "Edited by hand.", noteDraftEdited: true },
    });
    // What `updateNoteDraft` records: the template rendered at the edit, before a BOL change.
    await db.auditEvent.create({
      data: {
        entityType: "FreightBooking",
        entityId: booking.id,
        action: "noteDraft.update",
        orderId: order.id,
        after: { noteDraft: "Edited by hand.", basis: "Your pallets left today. BOL OLD-1." },
      },
    });
    await signInAs(page, ["ADMIN"]);

    const dialog = await openDialog(page, zone.id, order.number);
    await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
    const editor = dialog.getByRole("textbox", { name: "Customer note" });
    await expect(editor).toHaveValue("Edited by hand.");
    const warning = dialog.getByRole("alert").filter({ hasText: "The booking changed" });
    await warning.getByRole("button", { name: "Reset to template" }).click();
    await expect(editor).toHaveValue(DRAFT, slowRender);
    await expect(warning).toHaveCount(0);
    expect(await db.freightBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({
      noteDraft: DRAFT,
      noteDraftEdited: false,
    });
  });
});

test("AUTO: the note shows read-only and is sent with Mark picked up", async ({ page }) => {
  test.setTimeout(90_000);
  await withNoteMode("AUTO", async () => {
    const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
    await signInAs(page, ["ADMIN"]);

    const dialog = await openDialog(page, zone.id, order.number);
    await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
    await expect(dialog.getByTestId("freight-note-text")).toHaveText(DRAFT);
    await expect(dialog).toContainText("This note is sent to the customer");
    await expect(dialog.getByRole("textbox", { name: "Customer note" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Mark picked up", exact: true }).click();
    await expect(dialog).toBeHidden(slowRender);
    expect((await customerNotes(order.id)).map((n) => n.content)).toEqual([DRAFT]);
  });
});

test("an Admin sends the note early from the order page; pickup doesn't send it again", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
  await signInAs(page, ["ADMIN"]);

  await page.goto(`/orders/${order.id}`, slowRender);
  const card = page.getByRole("region", { name: "Customer note" });
  await expect(card.getByRole("textbox", { name: "Customer note" })).toHaveValue(DRAFT, slowRender);
  await card.getByRole("button", { name: "Send to customer now" }).click();
  await expect(page.getByText("The customer note is on its way")).toBeVisible(slowRender);
  await expect(card).toContainText("The customer note was already sent.");
  expect((await customerNotes(order.id)).map((n) => n.content)).toEqual([DRAFT]);

  const dialog = await openDialog(page, zone.id, order.number);
  await dialog.getByRole("button", { name: "Picked up" }).click(slowRender);
  await expect(dialog).toContainText("The customer note was already sent.");
  await dialog.getByRole("button", { name: "Mark picked up", exact: true }).click();
  await expect(dialog).toBeHidden(slowRender);
  expect(await customerNotes(order.id)).toHaveLength(1);
});

test("a Scheduler sees the note draft read-only", async ({ page }) => {
  const { zone, order } = await bookedOrder({ noteDraft: DRAFT });
  const user = await signInAs(page, ["SCHEDULER"]);
  await db.userZone.create({ data: { userId: user.id, zoneId: zone.id } });

  const dialog = await openDialog(page, zone.id, order.number);
  await expect(dialog.getByTestId("freight-note-text")).toHaveText(DRAFT, slowRender);
  await expect(dialog).toContainText("An Admin reviews this note");
  await expect(dialog.getByRole("textbox", { name: "Customer note" })).toHaveCount(0);
});
