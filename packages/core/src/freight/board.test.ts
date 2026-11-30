import type { Db, FreightBookingStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { freightBoard, freightCounts } from "./board";

// SPEC-freight "Freight board" (#244): a freight zone's Ready orders with an open booking, in the
// order the Scheduler works them, and the nav's needs-quote count.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const freightZone = (name = "Freight") =>
  db.zone.create({
    data: { name, position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

const day = (n: number) => new Date(Date.UTC(2026, 10, n, 12));

/** A freight order in `status` with two pallets and, unless `booking` is null, a booking. */
async function freightOrder(
  zoneId: string,
  {
    status = "READY",
    orderedAt = day(20),
    booking = { status: "NEEDS_QUOTE" },
  }: {
    status?: "READY" | "PACKING" | "QA" | "COMPLETED";
    orderedAt?: Date;
    booking?: {
      status: FreightBookingStatus;
      requoteNeeded?: boolean;
      pickedUpAt?: Date;
    } | null;
  } = {},
) {
  const { order } = await createOrder(db, {
    zoneId,
    status,
    orderedAt,
    lines: [{ quantity: 2, pickStatus: "PICKED" }],
    packages: [
      { pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] },
      {
        pallet: true,
        weightOz: 6400,
        dimensions: { lengthIn: 48, widthIn: 40, heightIn: 36 },
        items: [{ line: 0, quantity: 1 }],
      },
    ],
  });
  if (booking) {
    const carrier =
      booking.status === "NEEDS_QUOTE" && !booking.requoteNeeded
        ? null
        : await db.freightCarrier.create({ data: { name: `C ${crypto.randomUUID()}` } });
    await db.freightBooking.create({
      data: {
        orderId: order.id,
        currency: "USD",
        status: booking.status,
        requoteNeeded: booking.requoteNeeded ?? false,
        pickedUpAt: booking.pickedUpAt ?? null,
        ...(carrier ? { carrierId: carrier.id, costCents: 10_000, bolNumber: "BOL-1" } : {}),
      },
    });
  }
  return order;
}

describe("freightBoard", () => {
  it("shows only Ready orders of the zone with an open booking, in working order", async () => {
    const zone = await freightZone();
    const other = await freightZone("Freight 2");
    const booked = await freightOrder(zone.id, {
      orderedAt: day(1),
      booking: { status: "BOOKED" },
    });
    const newer = await freightOrder(zone.id, { orderedAt: day(5) });
    const older = await freightOrder(zone.id, { orderedAt: day(2) });
    const requote = await freightOrder(zone.id, {
      orderedAt: day(9),
      booking: { status: "NEEDS_QUOTE", requoteNeeded: true },
    });
    // Not on the board: still in QA or Packing, picked up, cancelled, or another zone's.
    await freightOrder(zone.id, { status: "QA", booking: null });
    await freightOrder(zone.id, { status: "PACKING", booking: { status: "NEEDS_QUOTE" } });
    await freightOrder(zone.id, { booking: { status: "CANCELLED" } });
    await freightOrder(other.id);

    const actor = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });
    const board = await freightBoard(db, actor, { zoneId: zone.id });

    expect(board.rows.map((row) => row.orderId)).toEqual([
      requote.id,
      older.id,
      newer.id,
      booked.id,
    ]);
    expect(await freightCounts(db, actor, { zoneId: zone.id })).toEqual({ needsQuote: 3 });
  });

  it("gives each row its customer, ship-to, pallets and booking", async () => {
    const zone = await freightZone();
    const order = await freightOrder(zone.id);
    await db.order.update({
      where: { id: order.id },
      data: {
        customerName: "Maria Lopez",
        shippingAddress: {
          name: "Maria Lopez",
          company: "Lopez Boutique",
          city: "Austin",
          state: "TX",
        },
      },
    });
    const admin = await createActor(db, ["ADMIN"]);
    const [row] = (await freightBoard(db, admin, { zoneId: zone.id })).rows;

    expect(row).toMatchObject({
      number: order.number,
      customerName: "Maria Lopez",
      company: "Lopez Boutique",
      city: "Austin",
      state: "TX",
      totalWeightOz: 14_400,
      noteStatus: "NONE",
      booking: { status: "NEEDS_QUOTE", carrier: null, costCents: null, version: 1 },
    });
    expect(row?.pallets).toEqual([
      expect.objectContaining({
        number: 1,
        lengthIn: 48,
        widthIn: 40,
        heightIn: 50,
        weightOz: 8000,
      }),
      expect.objectContaining({
        number: 2,
        lengthIn: 48,
        widthIn: 40,
        heightIn: 36,
        weightOz: 6400,
      }),
    ]);
  });

  it("shows when the paperwork was printed: the invoice and every pallet's placard", async () => {
    const zone = await freightZone();
    const order = await freightOrder(zone.id);
    const admin = await createActor(db, ["ADMIN"]);
    const printedAt = async () =>
      (await freightBoard(db, admin, { zoneId: zone.id })).rows[0]?.paperworkPrintedAt;

    expect(await printedAt()).toBeNull();
    // The invoice alone, then one placard of two: still not printed.
    await db.freightPaperwork.create({
      data: { orderId: order.id, invoicePrintedAt: day(21), updatedAt: day(21) },
    });
    const [first, second] = await db.package.findMany({
      where: { orderId: order.id },
      orderBy: { number: "asc" },
    });
    await db.package.update({ where: { id: first?.id }, data: { placardPrintedAt: day(22) } });
    expect(await printedAt()).toBeNull();

    await db.package.update({ where: { id: second?.id }, data: { placardPrintedAt: day(23) } });
    expect(await printedAt()).toEqual(day(23));
  });

  it("lists the last 7 days' pickups apart, newest first", async () => {
    const zone = await freightZone();
    const now = Date.now();
    const recent = await freightOrder(zone.id, {
      status: "COMPLETED",
      booking: { status: "PICKED_UP", pickedUpAt: new Date(now - 2 * 86_400_000) },
    });
    const latest = await freightOrder(zone.id, {
      status: "COMPLETED",
      booking: { status: "PICKED_UP", pickedUpAt: new Date(now - 3_600_000) },
    });
    await freightOrder(zone.id, {
      status: "COMPLETED",
      booking: { status: "PICKED_UP", pickedUpAt: new Date(now - 8 * 86_400_000) },
    });

    const admin = await createActor(db, ["ADMIN"]);
    const board = await freightBoard(db, admin, { zoneId: zone.id });
    expect(board.rows).toEqual([]);
    expect(board.recentlyPickedUp.map((row) => row.orderId)).toEqual([latest.id, recent.id]);
  });

  it("is forbidden without freight.book, and to a user without the zone", async () => {
    const zone = await freightZone();
    const packer = await createActor(db, ["PACKER", "QA"], { zoneIds: [zone.id] });
    await expect(freightBoard(db, packer, { zoneId: zone.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    await expect(freightCounts(db, packer, { zoneId: zone.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    const elsewhere = await createActor(db, ["SCHEDULER"]);
    await expect(freightBoard(db, elsewhere, { zoneId: zone.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    await expect(freightCounts(db, elsewhere, { zoneId: zone.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });
});
