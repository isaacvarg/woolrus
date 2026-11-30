import { ZoneRuleConditions } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import { DEMO_FREIGHT_ZONE, seedDemoZones } from "@woolrus/db/demo-zones";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import type { UserActor } from "../permissions";
import { queueCounts } from "../workflow/queries";
import { hasZoneAccess } from "./access";
import { placeNewOrder } from "./assign";

// The zones dev seed (#238): a Freight zone with a rule that sends freight orders there, a freight
// crew user who works only there, and demo orders in it. It has to describe what zones accept.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let admin: UserActor;
beforeEach(async () => {
  await resetDb(db);
  admin = await createActor(db, ["ADMIN"]);
});

const freightZone = () =>
  db.zone.findFirstOrThrow({ where: { name: DEMO_FREIGHT_ZONE, archivedAt: null } });

describe("seedDemoZones", () => {
  it("adds a pick → QA → pack Freight zone and a valid rule that sends freight orders there", async () => {
    await seedDemoOrders(db);
    await seedDemoZones(db);

    const zone = await freightZone();
    expect(zone).toMatchObject({ stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" });
    const rules = await db.zoneRule.findMany({ where: { zoneId: zone.id } });
    expect(rules).toHaveLength(1);
    expect(ZoneRuleConditions.safeParse(rules[0]?.conditions).success).toBe(true);

    const placed = await db.$transaction((tx) =>
      placeNewOrder(tx, { shippingMethod: "LTL Freight", lines: [] }),
    );
    expect(placed).toMatchObject({ zoneId: zone.id, zoneSource: "RULE" });
    const parcel = await db.$transaction((tx) =>
      placeNewOrder(tx, { shippingMethod: "Flat rate", lines: [] }),
    );
    expect(parcel.zoneSource).toBe("DEFAULT");
  });

  it("adds a freight crew user who works only in Freight, and demo staff keep Standard", async () => {
    await seedDemoOrders(db);
    await seedDemoZones(db);
    const zone = await freightZone();
    const standard = await standardZoneId(db);

    const crew = await db.user.findMany({ where: { zones: { some: { zoneId: zone.id } } } });
    expect(crew).toHaveLength(1);
    const [user] = crew;
    expect(user?.roles).toEqual(expect.arrayContaining(["PICKER", "PACKER", "QA"]));
    const freighter: UserActor = {
      userId: user?.id ?? "",
      roles: user?.roles ?? [],
      stationId: null,
    };
    expect(await hasZoneAccess(db, freighter, zone.id)).toBe(true);
    expect(await hasZoneAccess(db, freighter, standard)).toBe(false);

    // The demo floor people did the Standard work, so they can open Standard's queues.
    const picker = await db.user.findUniqueOrThrow({
      where: { email: "demo-picker@example.test" },
      include: { zones: true },
    });
    expect(picker.zones.map((z) => z.zoneId)).toEqual([standard]);
  });

  it("puts demo orders in Freight's queues and keeps Standard's, and re-running adds nothing", async () => {
    await seedDemoOrders(db);
    await seedDemoZones(db);
    const zone = await freightZone();

    const freight = await queueCounts(db, admin, { zoneId: zone.id });
    expect(freight.PENDING).toBeGreaterThan(0);
    expect(freight.PICKING).toBeGreaterThan(0);
    expect(freight.QA).toBeGreaterThan(0);
    const standard = await queueCounts(db, admin, { zoneId: await standardZoneId(db) });
    expect(standard.PENDING).toBeGreaterThan(0);

    // QA comes before packing there: QA orders are picked, with no packages yet.
    const qa = await db.order.findMany({
      where: { zoneId: zone.id, status: "QA" },
      include: { items: true, packages: true },
    });
    for (const order of qa) {
      expect(order.packages).toHaveLength(0);
      for (const item of order.items) expect(item.pickedQuantity).toBe(item.quantity);
    }

    const before = {
      zones: await db.zone.count(),
      rules: await db.zoneRule.count(),
      users: await db.user.count(),
      orders: await db.order.count(),
    };
    await seedDemoZones(db);
    expect({
      zones: await db.zone.count(),
      rules: await db.zoneRule.count(),
      users: await db.user.count(),
      orders: await db.order.count(),
    }).toEqual(before);
  });
});
