import type { PickGroupFilter } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder, type LineSpec } from "../../test/factories";
import type { UserActor } from "../permissions";
import { createPickGroup } from "./groups";
import { getPickGroups } from "./queries";

/**
 * SPEC-picking A2, criterion 26: the pick groups read over a full candidate read, 500 Pending
 * orders of five lines, with 10 groups of 10 filters, in under 300 ms at p95. Most filters miss,
 * so most orders are tested against every filter before falling to the catch-all.
 */

const db: Db = testDb();
const RUNS = 30;
let picker: UserActor;

beforeAll(async () => {
  await resetDb(db);
  picker = await createActor(db, ["PICKER"]);
  const admin = await createActor(db, ["ADMIN"]);
  const catalog = await createOrder(db, {
    lines: Array.from({ length: 20 }, (_, i) => ({ name: `Product ${i}`, variation: {} })),
  });
  // With the catalog order, 500 in all: exactly the cap.
  for (let n = 0; n < 499; n += 1) {
    const lines: LineSpec[] = Array.from({ length: 5 }, (_, i) => ({
      sameAs: catalog.items[(n * 7 + i * 3) % 20] as never,
      quantity: 1 + (i % 3),
    }));
    await createOrder(db, { lines, orderedAt: new Date(Date.now() - (600 - n) * 60_000) });
  }
  for (let g = 0; g < 10; g += 1) {
    const filters: PickGroupFilter[] = Array.from({ length: 10 }, (_, f) =>
      f % 3 === 0
        ? { type: "skuContains", value: `none-${g}-${f}` }
        : f % 3 === 1
          ? {
              type: "itemType",
              lumexiaItemTypeId: `00000000-0000-4000-8000-0000000000${g}${f}`,
            }
          : { type: "nameContains", value: g === 9 && f === 2 ? "Product 1" : `nope ${g} ${f}` },
    );
    await createPickGroup(db, admin, {
      idempotencyKey: `bench-group-${String(g).padStart(4, "0")}`,
      name: `Group ${g}`,
      filters,
      match: "any",
    });
  }
}, 300_000);
afterAll(() => db.$disconnect());

describe("pick groups timing", () => {
  it("reads 500 Pending orders of five lines into 10 groups of 10 filters under 300 ms at p95", async () => {
    const zoneId = await standardZoneId(db);
    const times: number[] = [];
    for (let run = 0; run < RUNS; run += 1) {
      const start = performance.now();
      const { groups, truncated } = await getPickGroups(db, picker, { zoneId });
      times.push(performance.now() - start);
      expect(groups).toHaveLength(11);
      expect(truncated).toBe(false);
      expect(groups.reduce((sum, g) => sum + g.orders.length, 0)).toBe(500);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.ceil(RUNS * 0.95) - 1]).toBeLessThan(300);
  });
});
