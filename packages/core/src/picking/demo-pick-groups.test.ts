import type { Db } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import { seedPickGroups } from "@woolrus/db/demo-pick-groups";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { listPickGroups, updatePickGroup } from "./groups";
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
    expect(groups.map((g) => [g.name, g.filters, g.match])).toEqual([
      ["Samples", [{ type: "nameContains", value: "Sample" }], "any"],
      ["Pails", [{ type: "nameContains", value: "Pail" }], "any"],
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

  // SPEC-picking A3 "Dev data": "Only these items" visibly moves the mixed pail order out of Pails.
  it("has a mixed pail order that leaves Pails when it's set to only these items", async () => {
    await seedDemoOrders(db);
    await seedPickGroups(db);
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    const zoneId = await standardZoneId(db);
    const mixed = await db.order.findFirstOrThrow({
      where: { customerName: "Víctor Lara" },
    });
    const cardsOf = async () => {
      const { groups } = await getPickGroups(db, picker, { zoneId });
      const ids = (name: string | null) =>
        groups.find((c) => (c.group?.name ?? null) === name)?.orders.map((o) => o.id) ?? [];
      return { pails: ids("Pails"), rest: ids(null) };
    };

    const before = await cardsOf();
    expect(before.pails).toContain(mixed.id);

    const pails = (await listPickGroups(db, admin)).groups.find((g) => g.name === "Pails");
    if (!pails) throw new Error("no Pails group");
    await updatePickGroup(db, admin, { ...pails, match: "all" });

    const after = await cardsOf();
    expect(after.pails).not.toContain(mixed.id);
    expect(after.rest).toContain(mixed.id);
    expect(after.pails).toHaveLength(before.pails.length - 1);
  });
});
