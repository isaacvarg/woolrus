import { readFileSync } from "node:fs";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";

// SPEC-zones success criterion 1. The test database is already migrated, so the test puts orders
// back as they were before it (no zone, no zones table rows, nullable column) inside a transaction,
// replays the migration's backfill section, checks the result, and rolls everything back.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const migration = readFileSync(
  new URL("../../../db/prisma/migrations/20261124120000_zones/migration.sql", import.meta.url),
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

class Rollback extends Error {}

describe("zones backfill", () => {
  it("creates Standard as the only default zone and puts every order in it", async () => {
    await createOrder(db, { status: "PENDING" });
    await createOrder(db, { status: "QA" });
    await createOrder(db, { status: "COMPLETED" });

    let result: { zones: unknown[]; orders: unknown[] } | undefined;
    await db
      .$transaction(async (tx) => {
        // Before the migration: no zones, and orders have no zone.
        await tx.$executeRawUnsafe(`ALTER TABLE orders DROP CONSTRAINT orders_zone_id_fkey`);
        await tx.$executeRawUnsafe(`ALTER TABLE orders ALTER COLUMN zone_id DROP NOT NULL`);
        await tx.$executeRawUnsafe(`UPDATE orders SET zone_id = NULL, zone_source = 'MANUAL'`);
        await tx.$executeRawUnsafe(`DELETE FROM zones`);

        for (const sql of backfillStatements()) await tx.$executeRawUnsafe(sql);

        result = {
          zones: await tx.$queryRawUnsafe(
            `SELECT name, position, stage_order::text, shipping_mode::text, is_default, archived_at FROM zones`,
          ),
          orders: await tx.$queryRawUnsafe(
            `SELECT z.name, o.zone_source::text, o.zone_rule_id
             FROM orders o JOIN zones z ON z.id = o.zone_id`,
          ),
        };
        const [column] = await tx.$queryRawUnsafe<{ is_nullable: string }[]>(
          `SELECT is_nullable FROM information_schema.columns
           WHERE table_name = 'orders' AND column_name = 'zone_id'`,
        );
        expect(column?.is_nullable).toBe("NO");
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(result?.zones).toEqual([
      {
        name: "Standard",
        position: 0,
        stage_order: "PICK_PACK_QA",
        shipping_mode: "CARRIER_LABELS",
        is_default: true,
        archived_at: null,
      },
    ]);
    expect(result?.orders).toEqual(
      Array.from({ length: 3 }, () => ({
        name: "Standard",
        zone_source: "DEFAULT",
        zone_rule_id: null,
      })),
    );
  });

  it("keeps the hand-written zone constraints", async () => {
    const insert = (values: string) =>
      db.$executeRawUnsafe(
        `INSERT INTO zones (id, name, position, stage_order, shipping_mode, is_default, archived_at, updated_at)
         VALUES (gen_random_uuid(), ${values}, now())`,
      );
    await insert(`'Standard', 0, 'PICK_PACK_QA', 'CARRIER_LABELS', true, NULL`);
    await expect(insert(`'Other', 1, 'PICK_PACK_QA', 'FREIGHT', true, NULL`)).rejects.toThrow(
      /zones_one_default/,
    );
    await expect(insert(`'STANDARD', 1, 'PICK_PACK_QA', 'FREIGHT', false, NULL`)).rejects.toThrow(
      /zones_name_active_key/,
    );
    await expect(insert(`'Standard', 1, 'PICK_PACK_QA', 'FREIGHT', false, now()`)).resolves.toBe(1);
    await expect(insert(`'F', 1, 'PICK_QA_PACK', 'CARRIER_LABELS', false, NULL`)).rejects.toThrow(
      /zones_labels_need_pack_before_qa/,
    );
    await expect(
      db.$executeRawUnsafe(`UPDATE zones SET archived_at = now() WHERE is_default`),
    ).rejects.toThrow(/zones_default_not_archived/);
  });
});
