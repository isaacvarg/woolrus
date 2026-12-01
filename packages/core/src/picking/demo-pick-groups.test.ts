import type { Db } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import { seedPickGroups } from "@woolrus/db/demo-pick-groups";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { listPickGroups } from "./groups";
import { getPickGroups } from "./queries";

// Pick groups dev data (SPEC-picking A2 "Dev data"): Samples and Pails, valid for the contract, and
// demo products linked to Lumexia item types.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

describe("seedPickGroups", () => {
  it("adds Samples and Pails once, and links demo products to item types", async () => {
    await seedDemoOrders(db);
    expect(await seedPickGroups(db)).toBe(2);
    expect(await seedPickGroups(db)).toBe(0);

    const admin = await createActor(db, ["ADMIN"]);
    const { groups } = await listPickGroups(db, admin);
    expect(groups.map((g) => [g.name, g.filters])).toEqual([
      ["Samples", [{ type: "nameContains", value: "Sample" }]],
      ["Pails", [{ type: "nameContains", value: "Pail" }]],
    ]);
    expect(
      await db.product.count({ where: { name: { contains: "Sample", mode: "insensitive" } } }),
    ).toBeGreaterThan(0);
    expect(await db.product.count({ where: { lumexiaItemTypeId: { not: null } } })).toBe(5);

    // The Pending queue's Samples and Pails cards each have orders to pick.
    const picker = await createActor(db, ["PICKER"]);
    const cards = await getPickGroups(db, picker, { zoneId: await standardZoneId(db) });
    const samples = cards.groups.find((c) => c.group?.name === "Samples");
    const pails = cards.groups.find((c) => c.group?.name === "Pails");
    expect(samples?.orders.length).toBeGreaterThan(0);
    expect(pails?.orders.length).toBeGreaterThan(1);
  });
});
