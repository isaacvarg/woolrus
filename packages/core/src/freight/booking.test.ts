import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { UserActor } from "../permissions";
import { cancel, forceStatus, repack } from "../workflow/service";
import { bookFreight } from "./booking";

// SPEC-freight "Booking" (#244): one booking per freight order, made when it first reaches Ready,
// booked and edited by a Scheduler, cancelled with its order.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const freightZone = () =>
  db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

const dds = (archived = false) =>
  db.freightCarrier.create({
    data: { name: `DDS ${crypto.randomUUID()}`, archivedAt: archived ? new Date() : null },
  });

const bookingOf = (orderId: string) => db.freightBooking.findUnique({ where: { orderId } });

/** A freight order in QA with two pallets, moved to Ready by an Admin. */
async function readyFreightOrder(zoneId?: string) {
  const zone = zoneId ?? (await freightZone()).id;
  const admin = await createActor(db, ["ADMIN"]);
  const { order } = await createOrder(db, {
    zoneId: zone,
    status: "QA",
    lines: [{ quantity: 2, pickStatus: "PICKED" }],
    packages: [
      { pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] },
      { pallet: true, weightOz: 6400, items: [{ line: 0, quantity: 1 }] },
    ],
  });
  const ready = await forceStatus(db, admin, {
    orderId: order.id,
    expectedVersion: order.version,
    to: "READY",
    reason: "test",
  });
  return { order: ready, zoneId: zone, admin };
}

async function scheduler(zoneId: string): Promise<UserActor> {
  return createActor(db, ["SCHEDULER"], { zoneIds: [zoneId] });
}

const bookInput = (orderId: string, carrierId: string, extra: object = {}) => ({
  orderId,
  expectedVersion: 1,
  carrierId,
  costCents: 42_500,
  bolNumber: "BOL-104233",
  pickupDate: "2026-11-27",
  quoteRef: "Q-77",
  schedulerNotes: "Liftgate",
  ...extra,
});

describe("booking lifecycle", () => {
  it("creates a needs-quote booking when a freight order reaches Ready, in the order's currency", async () => {
    const { order } = await readyFreightOrder();
    expect(await bookingOf(order.id)).toMatchObject({
      status: "NEEDS_QUOTE",
      requoteNeeded: false,
      currency: "USD",
      carrierId: null,
      version: 1,
    });
  });

  it("makes no booking for a carrier-label order reaching Ready", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { order } = await createOrder(db, { status: "QA" });
    await forceStatus(db, admin, {
      orderId: order.id,
      expectedVersion: order.version,
      to: "READY",
      reason: "test",
    });
    expect(await bookingOf(order.id)).toBeNull();
  });

  it("keeps the booking it has when the order comes back to Ready", async () => {
    const { order, zoneId, admin } = await readyFreightOrder();
    const carrier = await dds();
    await bookFreight(db, await scheduler(zoneId), bookInput(order.id, carrier.id));
    const packing = await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );
    await forceStatus(db, admin, {
      orderId: order.id,
      expectedVersion: packing.version,
      to: "READY",
      reason: "test",
    });
    expect(await db.freightBooking.count({ where: { orderId: order.id } })).toBe(1);
    expect(await bookingOf(order.id)).toMatchObject({ bolNumber: "BOL-104233" });
  });

  it("cancels the booking when the order is cancelled", async () => {
    const { order, admin } = await readyFreightOrder();
    await cancel(db, admin, {
      orderId: order.id,
      expectedVersion: order.version,
      reason: "customer changed their mind",
    });
    expect(await bookingOf(order.id)).toMatchObject({ status: "CANCELLED" });
  });
});

describe("booking audits", () => {
  const unscoped = () =>
    db.auditEvent.findMany({
      where: { entityType: "FreightBooking", orderId: null },
      select: { action: true },
    });

  it("carry the order's id through create, book, update, requote, reopen and cancel", async () => {
    const { order, zoneId, admin } = await readyFreightOrder();
    const carrier = await dds();
    const actor = await scheduler(zoneId);
    const booked = await bookFreight(db, actor, bookInput(order.id, carrier.id));
    await bookFreight(
      db,
      actor,
      bookInput(order.id, carrier.id, { expectedVersion: booked.version, costCents: 1 }),
    );
    const packing = await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );
    const cancelled = await cancel(db, admin, {
      orderId: order.id,
      expectedVersion: packing.version,
      reason: "gone",
    });
    await forceStatus(db, admin, {
      orderId: order.id,
      expectedVersion: cancelled.version,
      to: "READY",
      reason: "back",
    });

    const actions = (
      await db.auditEvent.findMany({
        where: { entityType: "FreightBooking", orderId: order.id },
        select: { action: true },
      })
    ).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(["create", "book", "update", "requote", "cancel", "reopen"]),
    );
    expect(await unscoped()).toEqual([]);
  });

  it("an Admin forcing a freight order past Ready cancels its open booking", async () => {
    const { order, admin } = await readyFreightOrder();
    await forceStatus(db, admin, {
      orderId: order.id,
      expectedVersion: order.version,
      to: "COMPLETED",
      reason: "shipped another way",
    });
    expect(await bookingOf(order.id)).toMatchObject({ status: "CANCELLED" });
    expect(
      await db.auditEvent.findFirst({ where: { entityType: "FreightBooking", action: "cancel" } }),
    ).toMatchObject({ orderId: order.id });
  });
});

describe("bookFreight", () => {
  it("books a needs-quote order: carrier, cost, BOL, pickup date and quote ref, audited", async () => {
    const { order, zoneId } = await readyFreightOrder();
    const carrier = await dds();
    const actor = await scheduler(zoneId);

    const booking = await bookFreight(db, actor, bookInput(order.id, carrier.id));

    expect(booking).toMatchObject({
      status: "BOOKED",
      carrier: { id: carrier.id, name: carrier.name, archived: false },
      costCents: 42_500,
      currency: "USD",
      bolNumber: "BOL-104233",
      pickupDate: "2026-11-27",
      quoteRef: "Q-77",
      schedulerNotes: "Liftgate",
      bookedByName: "Test User",
      version: 2,
    });
    expect(booking.bookedAt).toBeInstanceOf(Date);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityType: "FreightBooking", entityId: booking.id, action: "book" },
    });
    expect(audit).toMatchObject({
      actorId: actor.userId,
      before: expect.objectContaining({ status: "NEEDS_QUOTE", bolNumber: null }),
      after: expect.objectContaining({ status: "BOOKED", bolNumber: "BOL-104233" }),
    });
  });

  it("edits a booked order until pickup, audited with before and after", async () => {
    const { order, zoneId } = await readyFreightOrder();
    const carrier = await dds();
    const actor = await scheduler(zoneId);
    await bookFreight(db, actor, bookInput(order.id, carrier.id));

    const edited = await bookFreight(
      db,
      actor,
      bookInput(order.id, carrier.id, { expectedVersion: 2, costCents: 39_900, pickupDate: null }),
    );

    expect(edited).toMatchObject({ status: "BOOKED", costCents: 39_900, pickupDate: null });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityType: "FreightBooking", action: "update" },
    });
    expect(audit.before).toMatchObject({ costCents: 42_500, pickupDate: "2026-11-27" });
    expect(audit.after).toMatchObject({ costCents: 39_900, pickupDate: null });
  });

  it("clears a re-quote flag on booking again", async () => {
    const { order, zoneId } = await readyFreightOrder();
    await db.freightBooking.update({ where: { orderId: order.id }, data: { requoteNeeded: true } });
    const booking = await bookFreight(
      db,
      await scheduler(zoneId),
      bookInput(order.id, (await dds()).id),
    );
    expect(booking).toMatchObject({ status: "BOOKED", requoteNeeded: false });
  });

  it("refuses a stale form", async () => {
    const { order, zoneId } = await readyFreightOrder();
    const carrier = await dds();
    const actor = await scheduler(zoneId);
    await bookFreight(db, actor, bookInput(order.id, carrier.id));
    await expect(bookFreight(db, actor, bookInput(order.id, carrier.id))).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.freight.bookingStale",
    });
  });

  it("refuses an archived carrier for a new choice, but keeps it on the booking that has it", async () => {
    const { order, zoneId } = await readyFreightOrder();
    const actor = await scheduler(zoneId);
    const archived = await dds(true);
    await expect(bookFreight(db, actor, bookInput(order.id, archived.id))).rejects.toMatchObject({
      messageKey: "errors.freight.carrierArchived",
    });

    const carrier = await dds();
    await bookFreight(db, actor, bookInput(order.id, carrier.id));
    await db.freightCarrier.update({ where: { id: carrier.id }, data: { archivedAt: new Date() } });
    const edited = await bookFreight(
      db,
      actor,
      bookInput(order.id, carrier.id, { expectedVersion: 2, bolNumber: "BOL-2" }),
    );
    expect(edited).toMatchObject({ bolNumber: "BOL-2", carrier: { archived: true } });
  });

  it("refuses an order that isn't Ready, or whose booking is picked up or cancelled", async () => {
    const { order, zoneId, admin } = await readyFreightOrder();
    const carrier = await dds();
    const actor = await scheduler(zoneId);
    await db.$transaction((tx) =>
      repack(tx, admin, { orderId: order.id, expectedVersion: order.version, reason: "redo" }),
    );
    await expect(bookFreight(db, actor, bookInput(order.id, carrier.id))).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.freight.notReady",
    });

    const other = await readyFreightOrder(zoneId);
    await db.freightBooking.update({
      where: { orderId: other.order.id },
      data: { status: "CANCELLED" },
    });
    await expect(
      bookFreight(db, actor, bookInput(other.order.id, carrier.id)),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.bookingClosed" });
  });

  it("is NOT_FOUND for an order without a booking", async () => {
    const zone = await freightZone();
    const { order } = await createOrder(db, { zoneId: zone.id, status: "READY" });
    await expect(
      bookFreight(db, await scheduler(zone.id), bookInput(order.id, (await dds()).id)),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("is allowed for an Admin", async () => {
    const { order, admin } = await readyFreightOrder();
    await expect(
      bookFreight(db, admin, bookInput(order.id, (await dds()).id)),
    ).resolves.toMatchObject({ status: "BOOKED" });
  });

  it("is forbidden without freight.book, and to a Scheduler without the zone", async () => {
    const { order, zoneId } = await readyFreightOrder();
    const carrier = await dds();
    const qa = await createActor(db, ["QA", "PACKER"], { zoneIds: [zoneId] });
    await expect(bookFreight(db, qa, bookInput(order.id, carrier.id))).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    const elsewhere = await createActor(db, ["SCHEDULER"]);
    await expect(bookFreight(db, elsewhere, bookInput(order.id, carrier.id))).rejects.toMatchObject(
      { kind: "FORBIDDEN" },
    );
    expect(await bookingOf(order.id)).toMatchObject({ status: "NEEDS_QUOTE", version: 1 });
  });
});
