import type { Db } from "@woolrus/db";
import { AUTUMN_KIT, AUTUMN_RULE, seedDemoInserts } from "@woolrus/db/demo-inserts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { evaluateInserts } from "./evaluate";

// The inserts dev seed (#330): the Woolrus-only Autumn sample pack of five samples and the Autumn
// samples rule, in 2026's Sept 22 – Nov 30 window.

const db: Db = testDb();
afterAll(() => db.$disconnect());

beforeEach(async () => {
  await resetDb(db);
});

const seeded = () =>
  db.insertRule.findMany({
    include: {
      kit: {
        include: { components: { include: { product: { select: { sku: true } } } } },
      },
    },
  });

describe("seedDemoInserts", () => {
  it("adds the Autumn sample pack kit and the Autumn samples rule", async () => {
    expect(await seedDemoInserts(db)).toBe(1);
    const [rule, ...more] = await seeded();
    expect(more).toEqual([]);
    expect(rule).toMatchObject({
      name: AUTUMN_RULE,
      enabled: true,
      quantity: 1,
      customsValueCents: 100,
      conditions: [],
      startsAt: new Date("2026-09-22T05:00:00.000Z"),
      endsAt: new Date("2026-12-01T05:59:59.999Z"),
    });
    expect(rule?.kit).toMatchObject({ name: AUTUMN_KIT, sourceProductId: null });
    expect(rule?.kit?.components.map((c) => [c.product.sku, c.quantity])).toEqual([
      ["BASE1480S", 1],
      ["BASE1532S", 1],
      ["BASE1544S", 1],
      ["BASE1548S", 1],
      ["BASE1632S", 1],
    ]);
  });

  it("adds the pack to an order in the window, and nothing outside it", async () => {
    await seedDemoInserts(db);
    const inWindow = (await createOrder(db)).order;
    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, inWindow.id, { now: new Date("2026-10-15T12:00:00Z") }),
    );
    expect(decided.map((d) => d.outcome)).toEqual(["ADDED"]);
    expect(
      await db.orderItem.count({ where: { orderId: inWindow.id, soldAsId: { not: null } } }),
    ).toBe(5);

    const after = (await createOrder(db)).order;
    const none = await db.$transaction((tx) =>
      evaluateInserts(tx, after.id, { now: new Date("2026-12-03T12:00:00Z") }),
    );
    expect(none).toEqual([]);
  });

  it("reuses the store's samples, and re-running adds nothing", async () => {
    const aloe = await db.product.create({
      data: {
        wooProductId: 41480,
        type: "simple",
        name: "Aloe Gel Base | 4oz Sample",
        sku: "BASE1480S",
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await seedDemoInserts(db);
    expect(await seedDemoInserts(db)).toBe(0);
    const [rule, ...more] = await seeded();
    expect(more).toEqual([]);
    expect(rule?.kit?.components[0]?.productId).toBe(aloe.id);
    expect(await db.kit.count()).toBe(1);
    expect(await db.product.count({ where: { sku: "BASE1480S" } })).toBe(1);
  });

  it("leaves a rule or kit someone changed as it is", async () => {
    await seedDemoInserts(db);
    await db.insertRule.updateMany({ data: { enabled: false, chancePercent: 50 } });
    expect(await seedDemoInserts(db)).toBe(0);
    expect(await db.insertRule.findFirstOrThrow()).toMatchObject({
      enabled: false,
      chancePercent: 50,
    });
  });
});
