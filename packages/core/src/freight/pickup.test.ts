import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { forceStatus, transition } from "../workflow/service";
import { bookFreight } from "./booking";
import { markPickedUp } from "./pickup";

// SPEC-freight "Picked up" (#246): an Admin marks a booked freight order picked up; it becomes
// Completed, the booking PICKED_UP, and only then is a woo.push job queued.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'woo.push'`);
});

const jobs = () =>
  db.$queryRawUnsafe<{ data: { orderId: string } }[]>(
    `SELECT data FROM pgboss.job WHERE name = 'woo.push'`,
  );

const freightZone = () =>
  db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

const bookingOf = (orderId: string) => db.freightBooking.findUniqueOrThrow({ where: { orderId } });

/** A Ready freight order with one pallet, its booking as `NEEDS_QUOTE`. */
async function readyFreightOrder() {
  const zone = await freightZone();
  const admin = await createActor(db, ["ADMIN"], { zoneIds: [zone.id] });
  const { order } = await createOrder(db, {
    zoneId: zone.id,
    status: "QA",
    lines: [{ quantity: 1, pickStatus: "PICKED" }],
    packages: [{ pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] }],
  });
  await forceStatus(db, admin, {
    orderId: order.id,
    expectedVersion: order.version,
    to: "READY",
    reason: "test",
  });
  return { orderId: order.id, zoneId: zone.id, admin };
}

/** The same, booked by a Scheduler with DDS and a BOL. */
async function bookedFreightOrder() {
  const ready = await readyFreightOrder();
  const carrier = await db.freightCarrier.create({ data: { name: "DDS Freight" } });
  const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [ready.zoneId] });
  const booking = await bookFreight(db, scheduler, {
    orderId: ready.orderId,
    expectedVersion: 1,
    carrierId: carrier.id,
    costCents: 42_500,
    bolNumber: "BOL-104233",
  });
  return { ...ready, carrier, scheduler, booking };
}

describe("markPickedUp", () => {
  it("completes the order, marks the booking picked up and queues one woo.push, audited", async () => {
    const { orderId, admin, booking } = await bookedFreightOrder();
    const now = new Date("2026-11-27T22:15:00Z");

    const result = await markPickedUp(
      db,
      admin,
      { orderId, expectedVersion: booking.version, note: { send: false } },
      { now },
    );

    expect(result).toMatchObject({ status: "PICKED_UP", pickedUpAt: now });
    expect(await db.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
      status: "COMPLETED",
      completedAt: now,
      wooPushStatus: "PENDING",
      wooPushAttempts: 0,
    });
    expect(await bookingOf(orderId)).toMatchObject({
      status: "PICKED_UP",
      pickedUpById: admin.userId,
      pickedUpAt: now,
      version: booking.version + 1,
    });
    expect((await jobs()).map((j) => j.data.orderId)).toEqual([orderId]);
    const actions = (
      await db.auditEvent.findMany({ where: { actorId: admin.userId, at: now } })
    ).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["order.pickedUp", "pickUp"]));
    expect(
      await db.auditEvent.findFirstOrThrow({
        where: { entityType: "FreightBooking", action: "pickUp" },
      }),
    ).toMatchObject({ orderId });
    const stage = await db.orderStageEvent.findFirstOrThrow({
      where: { orderId, toStatus: "COMPLETED" },
    });
    expect(stage).toMatchObject({ fromStatus: "READY", actorId: admin.userId });
  });

  it("fails the freightBooked gate while the order needs a quote, touching nothing", async () => {
    const { orderId, admin } = await readyFreightOrder();
    await expect(
      markPickedUp(db, admin, { orderId, expectedVersion: 1, note: { send: false } }),
    ).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.workflow.gateFailed",
      unmet: [{ messageKey: "errors.workflow.gate.freightNotBooked" }],
    });
    expect(await bookingOf(orderId)).toMatchObject({ status: "NEEDS_QUOTE" });
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("READY");
    expect(await jobs()).toHaveLength(0);
  });

  it("fails the gate while a re-quote is needed", async () => {
    const { orderId, admin, booking } = await bookedFreightOrder();
    // What a pallet change does to the booking (SPEC-freight "Re-quote").
    await db.freightBooking.update({
      where: { orderId },
      data: { status: "NEEDS_QUOTE", requoteNeeded: true },
    });
    await expect(
      markPickedUp(db, admin, { orderId, expectedVersion: booking.version, note: { send: false } }),
    ).rejects.toMatchObject({
      messageKey: "errors.workflow.gateFailed",
      unmet: [{ messageKey: "errors.workflow.gate.freightRequoteNeeded" }],
    });
    expect(await jobs()).toHaveLength(0);
  });

  it("forbids a Scheduler before reading the order", async () => {
    const { orderId, scheduler, booking } = await bookedFreightOrder();
    await expect(
      markPickedUp(db, scheduler, {
        orderId,
        expectedVersion: booking.version,
        note: { send: false },
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(await bookingOf(orderId)).toMatchObject({ status: "BOOKED" });
  });

  it("refuses a stale booking version and a second pickup", async () => {
    const { orderId, admin, booking } = await bookedFreightOrder();
    await expect(
      markPickedUp(db, admin, {
        orderId,
        expectedVersion: booking.version - 1,
        note: { send: false },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.bookingStale" });

    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booking.version,
      note: { send: false },
    });
    await expect(
      markPickedUp(db, admin, {
        orderId,
        expectedVersion: booking.version + 1,
        note: { send: false },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.bookingClosed" });
    expect(await jobs()).toHaveLength(1);
  });

  it("has no booking for a carrier-label order, and the machine has no pickedUp move there", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { order } = await createOrder(db, { status: "READY" });
    await expect(
      markPickedUp(db, admin, { orderId: order.id, expectedVersion: 1, note: { send: false } }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    await expect(
      db.$transaction((tx) =>
        transition(tx, admin, {
          orderId: order.id,
          expectedVersion: order.version,
          to: "COMPLETED",
          kind: "pickedUp",
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.workflow.illegalTransition" });
  });
});
