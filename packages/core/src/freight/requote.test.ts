import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { addPallet, deletePackage, setPackageBox, setWeight } from "../packing/service";
import { repack, resume } from "../workflow/service";
import { moveOrderToZone } from "../zones/move";
import { bookFreight } from "./booking";

// SPEC-freight "Booking" → Re-quote (#245): a booked order whose pallets change goes back to needs
// quote with `requoteNeeded`, keeping the old carrier, cost and BOL. A booked order can't change zone.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const key = () => crypto.randomUUID();

const freightZone = (name = "Freight") =>
  db.zone.create({
    data: { name, position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

const bookingOf = (orderId: string) => db.freightBooking.findUniqueOrThrow({ where: { orderId } });

const bookedValues = { carrierId: expect.any(String), costCents: 42_500, bolNumber: "BOL-104233" };

/** A Ready freight order with two pallets, booked by a Scheduler. */
async function bookedReadyOrder() {
  const zone = await freightZone();
  const admin = await createActor(db, ["ADMIN"]);
  const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });
  const carrier = await db.freightCarrier.create({ data: { name: "DDS" } });
  const { order } = await createOrder(db, {
    zoneId: zone.id,
    status: "READY",
    lines: [{ quantity: 2, pickStatus: "PICKED" }],
    packages: [
      { pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] },
      { pallet: true, weightOz: 6400, items: [{ line: 0, quantity: 1 }] },
    ],
  });
  const created = await db.freightBooking.create({
    data: { orderId: order.id, currency: order.currency },
  });
  await bookFreight(db, scheduler, {
    orderId: order.id,
    expectedVersion: created.version,
    carrierId: carrier.id,
    costCents: 42_500,
    bolNumber: "BOL-104233",
  });
  return { zone, admin, scheduler, order };
}

/**
 * A freight order back in Packing whose booking still reads BOOKED, as a pallet change can only
 * find it if something reopened packing without re-quoting.
 */
async function bookedPackingOrder() {
  const zone = await freightZone();
  const packer = await createActor(db, ["PACKER"], { zoneIds: [zone.id] });
  const carrier = await db.freightCarrier.create({ data: { name: "DDS" } });
  const built = await createOrder(db, {
    zoneId: zone.id,
    status: "PACKING",
    version: 2,
    claimedById: packer.userId,
    lines: [{ quantity: 4, pickStatus: "PICKED" }],
    packages: [
      { pallet: true, weightOz: 6400 },
      { pallet: true, weightOz: 6400 },
    ],
  });
  await db.freightBooking.create({
    data: {
      orderId: built.order.id,
      currency: built.order.currency,
      status: "BOOKED",
      carrierId: carrier.id,
      costCents: 42_500,
      bolNumber: "BOL-104233",
      bookedAt: new Date(),
    },
  });
  return { zone, packer, ...built };
}

const requoteAudits = (bookingId: string) =>
  db.auditEvent.findMany({
    where: { entityType: "FreightBooking", entityId: bookingId, action: "requote" },
  });

describe("re-quote", () => {
  it("a repack sends a booked order back to needs quote, keeping the old values, audited", async () => {
    const { admin, order } = await bookedReadyOrder();
    const before = await bookingOf(order.id);

    await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );

    const after = await bookingOf(order.id);
    expect(after).toMatchObject({ status: "NEEDS_QUOTE", requoteNeeded: true, ...bookedValues });
    expect(after.version).toBe(before.version + 1);
    const [audit] = await requoteAudits(after.id);
    expect(audit).toMatchObject({
      before: expect.objectContaining({ status: "BOOKED", requoteNeeded: false }),
      after: expect.objectContaining({ status: "NEEDS_QUOTE", requoteNeeded: true }),
    });
  });

  it("a hold-resume that reopens packing re-quotes", async () => {
    const { zone, admin, order } = await bookedReadyOrder();
    // Held from Packing (as after a repack and a re-book that left it booked).
    await db.order.update({
      where: { id: order.id },
      data: { status: "ON_HOLD", heldFromStatus: "PACKING", zoneId: zone.id },
    });

    await resume(db, admin, { orderId: order.id, expectedVersion: order.version });

    expect(await bookingOf(order.id)).toMatchObject({
      status: "NEEDS_QUOTE",
      requoteNeeded: true,
      ...bookedValues,
    });
  });

  it.each([
    ["adding a pallet", "add"],
    ["removing a pallet", "delete"],
    ["resizing a pallet", "setBox"],
    ["reweighing a pallet", "setWeight"],
  ] as const)("%s re-quotes a booked order", async (_name, op) => {
    const { packer, order, packages } = await bookedPackingOrder();
    const first = packages[0]?.id ?? "";
    if (op === "add") {
      await addPallet(db, packer, {
        orderId: order.id,
        lengthIn: 48,
        widthIn: 40,
        heightIn: 30,
        weightOz: 3200,
        idempotencyKey: key(),
      });
    } else if (op === "delete") await deletePackage(db, packer, { packageId: first });
    else if (op === "setBox") {
      await setPackageBox(db, packer, {
        packageId: first,
        box: { lengthIn: 48, widthIn: 40, heightIn: 60 },
      });
    } else await setWeight(db, packer, { packageId: first, weightOz: 7000 });

    const booking = await bookingOf(order.id);
    expect(booking).toMatchObject({ status: "NEEDS_QUOTE", requoteNeeded: true, ...bookedValues });
    expect(await requoteAudits(booking.id)).toHaveLength(1);
  });

  it("leaves a booking that was never booked as plain needs quote", async () => {
    const zone = await freightZone();
    const admin = await createActor(db, ["ADMIN"]);
    const { order } = await createOrder(db, { zoneId: zone.id, status: "READY" });
    await db.freightBooking.create({ data: { orderId: order.id, currency: order.currency } });

    await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );

    expect(await bookingOf(order.id)).toMatchObject({
      status: "NEEDS_QUOTE",
      requoteNeeded: false,
    });
  });

  it("re-quotes once: a later pallet change on a re-quoted order writes nothing more", async () => {
    const { admin, order } = await bookedReadyOrder();
    const packing = await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );
    const packer = await createActor(db, ["PACKER"], { zoneIds: [packing.zoneId] });
    await db.order.update({
      where: { id: order.id },
      data: { claimedById: packer.userId, claimedAt: new Date() },
    });
    await addPallet(db, packer, {
      orderId: order.id,
      lengthIn: 48,
      widthIn: 40,
      heightIn: 30,
      weightOz: 3200,
      idempotencyKey: key(),
    });

    const booking = await bookingOf(order.id);
    expect(await requoteAudits(booking.id)).toHaveLength(1);
  });
});

describe("the zones freight booked check", () => {
  it("refuses to move a booked order to another zone", async () => {
    const { admin, order } = await bookedReadyOrder();
    const other = await freightZone("Freight 2");

    await expect(
      moveOrderToZone(db, admin, {
        orderId: order.id,
        zoneId: other.id,
        reason: "wrong zone",
        expectedVersion: order.version,
      }),
    ).rejects.toMatchObject({ messageKey: "errors.zones.freightBooked" });
  });

  it("lets a needs-quote order move", async () => {
    const zone = await freightZone();
    const other = await freightZone("Freight 2");
    const admin = await createActor(db, ["ADMIN"]);
    const { order } = await createOrder(db, { zoneId: zone.id, status: "READY" });
    await db.freightBooking.create({ data: { orderId: order.id, currency: order.currency } });

    const moved = await moveOrderToZone(db, admin, {
      orderId: order.id,
      zoneId: other.id,
      reason: "wrong zone",
      expectedVersion: order.version,
    });
    expect(moved.zoneId).toBe(other.id);
  });
});
