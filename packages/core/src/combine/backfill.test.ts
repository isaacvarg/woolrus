import { readFileSync } from "node:fs";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { orderAddressKey } from "./address-key";
import { combineOrders } from "./combine";
import { splitGroup, splitOrder } from "./split";

// SPEC-combined-orders "Schema additions": the migrations backfill `orders.address_key` for open
// orders with a SQL copy of `addressKey`. The test replays the latest one (which recomputes every
// open order's key, from the ship-to as resolved before the carrier's check) over orders with tricky
// addresses, inside a transaction it rolls back, and checks SQL and core agree on every one.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const migration = readFileSync(
  new URL(
    "../../../db/prisma/migrations/20261202100000_combined_orders_key_ignores_carrier/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

/** The backfill's statements. Function bodies are dollar-quoted, so split only outside them. */
function backfillStatements(): string[] {
  const section = /-- backfill:begin([\s\S]*)-- backfill:end/.exec(migration)?.[1];
  if (!section) throw new Error("migration has no backfill section");
  const statements: string[] = [];
  let current = "";
  let quoted = false;
  for (const line of section.split("\n")) {
    if (/^\s*--/.test(line)) continue;
    current += `${line}\n`;
    quoted = (line.match(/\$\$/g)?.length ?? 0) % 2 === 1 ? !quoted : quoted;
    if (!quoted && /;\s*$/.test(line)) {
      statements.push(current.trim().replace(/;$/, ""));
      current = "";
    }
  }
  return statements.filter(Boolean);
}

const street = { name: "Ana Pérez", address1: "123 Main St.", city: "Austin", state: "TX" };
const addresses: Record<string, string>[] = [
  { ...street, address2: "Apt 4", postalCode: "78701", country: "US" },
  { ...street, address2: "#4", postalCode: "78701-1234", country: "us" },
  { ...street, address2: "Apartment #4", postalCode: "787011234", country: "US" },
  { ...street, address2: "Suite #200", postalCode: "78701", country: "US" },
  { ...street, address2: "STE. 200", company: "Acme, Inc.", postalCode: "78701", country: "US" },
  {
    ...street,
    address1: "  123\tMain   St. ",
    name: "ANA PEREZ",
    postalCode: "78701",
    country: "US",
  },
  {
    ...street,
    address1: "Rue de l'Église 5",
    city: "Montréal",
    postalCode: "H2X 1Y4",
    country: "CA",
  },
  {
    ...street,
    address1: "O'Brien Rd. (rear) [dock] {b} ~ | \\ ^ _ ` @ ! ?",
    postalCode: "1234",
    country: "AU",
  },
  { ...street, address1: "Unit # 7, 1 King St", postalCode: "SW1A 1AA", country: "GB" },
  { ...street, address1: "   " },
  { name: "No street" },
];

describe("combined-orders address key backfill", () => {
  it("gives every open order the key core computes, and leaves closed orders without one", async () => {
    const open = [];
    for (const shippingAddress of addresses) {
      open.push((await createOrder(db, { shippingAddress })).order);
    }
    // Resolved from billing (shipping had no street), then corrected by the carrier.
    const shipToOriginal = { ...addresses[0], address1: "500 Congress Ave" };
    const shipTo = { ...shipToOriginal, city: "Austin City", postalCode: "78701-0001" };
    const withShipTo = (await createOrder(db, { shippingAddress: addresses[1] })).order;
    await db.order.update({ where: { id: withShipTo.id }, data: { shipTo, shipToOriginal } });
    const closed = [
      (await createOrder(db, { status: "COMPLETED" })).order,
      (await createOrder(db, { status: "CANCELLED" })).order,
    ];

    let keys = new Map<string, string | null>();
    await db
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE orders SET address_key = NULL`);
        for (const sql of backfillStatements()) await tx.$executeRawUnsafe(sql);
        const rows = await tx.$queryRawUnsafe<{ id: string; address_key: string | null }[]>(
          `SELECT id, address_key FROM orders`,
        );
        keys = new Map(rows.map((r) => [r.id, r.address_key]));
        const [left] = await tx.$queryRawUnsafe<{ count: number }[]>(
          `SELECT count(*)::int AS count FROM pg_proc WHERE proname LIKE 'combine\\_%'`,
        );
        expect(left?.count).toBe(0);
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    for (const [i, order] of open.entries()) {
      expect(keys.get(order.id), JSON.stringify(addresses[i])).toBe(
        orderAddressKey({ shippingAddress: addresses[i] }),
      );
    }
    expect(keys.get(withShipTo.id)).toBe(
      orderAddressKey({ shipToOriginal, shippingAddress: null }),
    );
    expect(keys.get(withShipTo.id)).not.toBe(
      orderAddressKey({ shipToOriginal: shipTo, shippingAddress: null }),
    );
    for (const order of closed) expect(keys.get(order.id)).toBeNull();
    // The samples aren't trivially equal: some share a key, others don't.
    expect(new Set(open.map((o) => keys.get(o.id))).size).toBeGreaterThan(4);
  });
});

describe("combined-orders former members backfill", () => {
  it("finds every order that left a group in the split audit rows", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const orders = [];
    for (const minutes of [30, 20, 10]) {
      const at = new Date(Date.now() - minutes * 60_000);
      orders.push((await createOrder(db, { orderedAt: at })).order);
    }
    const [a, b, c] = orders;
    if (!a || !b || !c) throw new Error("fixture");
    const group = await combineOrders(db, admin, {
      orders: orders.map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    const version = async () =>
      (await db.orderGroup.findUniqueOrThrow({ where: { id: group.id } })).version;
    await splitOrder(db, admin, {
      groupId: group.id,
      orderId: c.id,
      expectedVersion: await version(),
      reason: "Sooner",
    });
    await splitGroup(db, admin, {
      groupId: group.id,
      expectedVersion: await version(),
      reason: "Separately",
    });
    const sql = readFileSync(
      new URL(
        "../../../db/prisma/migrations/20261202110000_combined_orders_former_members/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );

    await db.$executeRawUnsafe(`UPDATE order_groups SET former_member_ids = '{}'`);
    await db.$executeRawUnsafe(sql.slice(sql.indexOf("UPDATE")));

    const row = await db.orderGroup.findUniqueOrThrow({ where: { id: group.id } });
    expect(row.formerMemberIds.toSorted()).toEqual([a.id, b.id, c.id].toSorted());
  });
});

class Rollback extends Error {}
