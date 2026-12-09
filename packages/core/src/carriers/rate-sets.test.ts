import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder, createRateSet } from "../../test/factories";
import { rateSetKey, upsertSingleRateSet } from "./rate-sets";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

describe("rateSetKey", () => {
  it("joins the numbers ascending", () => {
    expect(rateSetKey([3, 1, 2])).toBe("1+2+3");
    expect(rateSetKey([2])).toBe("2");
  });
});

describe("upsertSingleRateSet", () => {
  const fetch = (orderId: string, pkg: { id: string; number: number }) =>
    db.$transaction((tx) =>
      upsertSingleRateSet(tx, {
        orderId,
        packageId: pkg.id,
        packageNumber: pkg.number,
        generation: 1,
        ratesStatus: "READY",
        rateErrors: [],
        fetchedAt: new Date(),
      }),
    );

  it("holds only its package when the key's set held another box", async () => {
    const { order, packages } = await createOrder(db, { packages: [{}, {}] });
    const [one, two] = packages.map((p) => ({ id: p.id, number: p.number }));
    if (!one || !two) throw new Error("fixture");
    // Set "2" still holding the box that had number 2 before a renumber.
    const stale = await createRateSet(db, order.id, [{ id: one.id, number: 2 }]);

    const id = await fetch(order.id, two);

    expect(id).toBe(stale.id);
    const members = await db.rateSetPackage.findMany({ where: { rateSetId: id } });
    expect(members.map((m) => m.packageId)).toEqual([two.id]);
  });

  it("creates the set on first fetch and keeps it on the next", async () => {
    const { order, packages } = await createOrder(db, { packages: [{}] });
    const pkg = packages[0];
    if (!pkg) throw new Error("fixture");

    const first = await fetch(order.id, pkg);
    const second = await fetch(order.id, pkg);

    expect(second).toBe(first);
    expect(await db.rateSetPackage.count({ where: { rateSetId: first } })).toBe(1);
  });
});
