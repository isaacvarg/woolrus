import type { Db } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import { seedDemoFreight } from "@woolrus/db/demo-freight";
import { DEMO_FREIGHT_ZONE, seedDemoZones } from "@woolrus/db/demo-zones";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import type { UserActor } from "../permissions";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { freightBoard, freightCounts } from "./board";
import { listPaperwork } from "./paperwork";

// The freight dev seed (#251): a Scheduler in the Freight zone, and packed freight orders on
// pallets in each booking state, so a fresh dev stack's Freight board isn't empty. It has to
// describe what the board, the gates and the paperwork list accept.

const db: Db = testDb();
afterAll(() => db.$disconnect());

const now = new Date("2026-11-30T18:00:00Z");
let zoneId: string;
beforeEach(async () => {
  await resetDb(db);
  await seedDemoOrders(db);
  await seedDemoZones(db);
  await seedDemoFreight(db, { now });
  zoneId = (
    await db.zone.findFirstOrThrow({ where: { name: DEMO_FREIGHT_ZONE, archivedAt: null } })
  ).id;
});

async function scheduler(): Promise<UserActor> {
  const user = await db.user.findUniqueOrThrow({
    where: { email: "demo-scheduler@example.test" },
    include: { zones: true },
  });
  expect(user.roles).toEqual(["SCHEDULER"]);
  expect(user.zones.map((z) => z.zoneId)).toEqual([zoneId]);
  return { userId: user.id, roles: user.roles, stationId: null };
}

describe("seedDemoFreight", () => {
  it("fills the Scheduler's Freight board with re-quote, needs quote and booked rows", async () => {
    const actor = await scheduler();
    const board = await freightBoard(db, actor, { zoneId }, { now });
    expect(
      board.rows.map((r) => [r.customerName, r.booking.status, r.booking.requoteNeeded]),
    ).toEqual([
      ["Abejas Unidas", "NEEDS_QUOTE", true],
      ["Miel Dorada", "NEEDS_QUOTE", false],
      ["Cera Pura", "BOOKED", false],
    ]);
    const [requote, , booked] = board.rows;
    // A re-quote keeps the old booking as a starting point.
    expect(requote?.booking).toMatchObject({
      carrier: { name: "DDS Freight" },
      bolNumber: "DDS-889120",
    });
    expect(requote?.pallets).toHaveLength(3);
    expect(booked?.paperworkPrintedAt).toBeInstanceOf(Date);
    expect(booked?.noteStatus).toBe("DRAFT");
    expect(board.recentlyPickedUp.map((r) => [r.customerName, r.noteStatus])).toEqual([
      ["Panal Grande", "SENT"],
    ]);
    expect(await freightCounts(db, actor, { zoneId })).toEqual({ needsQuote: 2 });
  });

  it("packs every unit onto measured pallets, so the orders pass the packing gate", async () => {
    const ready = await db.order.findMany({
      where: { zoneId, status: "READY", freightBooking: { isNot: null } },
      include: { items: true, packages: { include: { items: true } } },
    });
    expect(ready).toHaveLength(3);
    for (const order of ready) {
      for (const item of order.items) {
        const packed = order.packages
          .flatMap((p) => p.items)
          .filter((i) => i.orderItemId === item.id)
          .reduce((n, i) => n + i.quantity, 0);
        expect(packed).toBe(item.quantity);
      }
      const snap = await db.$transaction((tx) => loadGateSnapshot(tx, order.id));
      expect(evaluateGate("palletsPacked", snap)).toEqual([]);
    }
  });

  it("leaves the unprinted orders on QA's Pallet paperwork list", async () => {
    const qa = await createActor(db, ["QA"]);
    await db.userZone.create({ data: { userId: qa.userId, zoneId } });
    const list = await listPaperwork(db, qa, { zoneId, tab: "pending" });
    const customers = list.rows.map((r) => r.customerName);
    expect(customers).toEqual(expect.arrayContaining(["Miel Dorada", "Abejas Unidas"]));
    expect(customers).not.toContain("Cera Pura");
  });

  it("marks printed placards applied and records the pickup on an Admin, as the app would", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    // Seed the freight orders again now that an Admin exists (its ids are 9,600,000+).
    await db.order.deleteMany({ where: { wooOrderId: { gte: 9_600_000, lt: 9_700_000 } } });
    await seedDemoFreight(db, { now });
    const printed = await db.package.findMany({
      where: { order: { zoneId }, kind: "PALLET", placardPrintedAt: { not: null } },
    });
    expect(printed.length).toBeGreaterThan(0);
    for (const pallet of printed) expect(pallet.placardAppliedAt).toEqual(pallet.placardPrintedAt);
    const pickedUp = await db.freightBooking.findFirstOrThrow({ where: { status: "PICKED_UP" } });
    expect(pickedUp.pickedUpById).toBe(admin.userId);
  });

  it("adds nothing when run again", async () => {
    const count = () =>
      Promise.all([db.order.count(), db.freightBooking.count(), db.user.count(), db.note.count()]);
    const before = await count();
    expect(await seedDemoFreight(db, { now })).toBe(0);
    expect(await count()).toEqual(before);
  });
});
