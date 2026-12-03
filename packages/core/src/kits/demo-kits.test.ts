import type { Db } from "@woolrus/db";
import { DEMO_PACK_ORDER, seedDemoKits } from "@woolrus/db/demo-kits";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { resolveLines } from "./resolve";

// The kits dev seed (#306): the 4-pack and 3-pack kits and a Pending order with 2 × the 4-pack,
// already resolved into gallons. It has to be exactly what import would have written.

const db: Db = testDb();
afterAll(() => db.$disconnect());

beforeEach(async () => {
  await resetDb(db);
});

const kitsBySource = async () =>
  (
    await db.kit.findMany({
      where: { archivedAt: null },
      select: {
        name: true,
        sourceProduct: { select: { sku: true } },
        components: { select: { quantity: true, product: { select: { sku: true } } } },
      },
    })
  ).map((k) => ({
    source: k.sourceProduct?.sku,
    components: k.components.map((c) => [c.product.sku, c.quantity]),
  }));

describe("seedDemoKits", () => {
  it("adds the 4-pack and 3-pack kits", async () => {
    await seedDemoKits(db);
    expect(await kitsBySource()).toEqual(
      expect.arrayContaining([
        { source: "BASE1548F", components: [["BASE1548G", 4]] },
        { source: "MP-004P3", components: [["MP-004B", 3]] },
      ]),
    );
  });

  it("adds a Pending order with 2 × the 4-pack resolved into 8 gallons, as import would", async () => {
    await seedDemoKits(db);
    const order = await db.order.findUniqueOrThrow({
      where: { wooOrderId: DEMO_PACK_ORDER },
      include: { items: { include: { components: true } } },
    });
    expect(order.status).toBe("PENDING");
    const pack = order.items.find((i) => i.sku === "BASE1548F");
    expect(pack).toMatchObject({ quantity: 2, kitResolution: "AUTO", kitVersion: 1 });
    expect(pack?.components).toEqual([
      expect.objectContaining({ sku: "BASE1548G", quantity: 8, soldAsId: pack?.id }),
    ]);

    // Resolving it again changes nothing: the seed wrote what resolution writes.
    const changed = await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));
    expect(changed).toEqual([]);
    // Its History shows the resolution.
    expect(
      await db.auditEvent.count({ where: { orderId: order.id, action: "orderItem.kitResolve" } }),
    ).toBe(1);
  });

  it("reuses the store's products and kits, and re-running adds nothing", async () => {
    const pack = await db.product.create({
      data: {
        wooProductId: 28837,
        type: "simple",
        name: "Gel Base | 4 Pack 8lb Gallons",
        sku: "BASE1548F",
        weightOz: 608,
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await seedDemoKits(db);
    const kit = await db.kit.findFirstOrThrow({ where: { sourceProduct: { sku: "BASE1548F" } } });
    expect(kit.sourceProductId).toBe(pack.id);

    const count = async () => ({
      products: await db.product.count(),
      kits: await db.kit.count(),
      orders: await db.order.count(),
      lines: await db.orderItem.count(),
    });
    const before = await count();
    await seedDemoKits(db);
    expect(await count()).toEqual(before);
  });
});
