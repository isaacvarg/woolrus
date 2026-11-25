import { readFileSync } from "node:fs";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";

// The freight_bookings migration gives freight orders already in Ready the booking they would have
// got on arriving there, so they show on the Freight board after the upgrade.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const migration = readFileSync(
  new URL(
    "../../../db/prisma/migrations/20261125173809_freight_bookings/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

function backfillStatements(): string[] {
  const section = /-- backfill:begin([\s\S]*)-- backfill:end/.exec(migration)?.[1];
  if (!section) throw new Error("migration has no backfill section");
  return section
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
}

describe("freight bookings backfill", () => {
  it("books Ready freight orders as needs quote, and nothing else", async () => {
    const zone = await db.zone.create({
      data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
    });
    const ready = await createOrder(db, { zoneId: zone.id, status: "READY" });
    const packing = await createOrder(db, { zoneId: zone.id, status: "PACKING" });
    const parcel = await createOrder(db, { status: "READY" });

    for (const sql of backfillStatements()) await db.$executeRawUnsafe(sql);
    // Running it again changes nothing.
    for (const sql of backfillStatements()) await db.$executeRawUnsafe(sql);

    const bookings = await db.freightBooking.findMany();
    expect(bookings).toEqual([
      expect.objectContaining({ orderId: ready.order.id, status: "NEEDS_QUOTE", currency: "USD" }),
    ]);
    expect(bookings.map((b) => b.orderId)).not.toContain(packing.order.id);
    expect(bookings.map((b) => b.orderId)).not.toContain(parcel.order.id);
  });
});
