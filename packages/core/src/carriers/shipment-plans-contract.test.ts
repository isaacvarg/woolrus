import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// SPEC-shipment-plans "Rollout", contract step (#347): the contract migration runs the backfill a
// last time, then refuses to drop anything while a rate has no rate set holding its package, a
// package label has no link row for its package, or a link row disagrees with the old tracking
// columns. Run here against a database built from every migration before it, with rows written
// the way release 1 writes them (old columns, filled in by the expand triggers).

const migrations = path.resolve(import.meta.dirname, "../../../db/prisma/migrations");
const contractDir = readdirSync(migrations).find((d) => d.endsWith("_shipment_plans_contract"));
if (!contractDir) throw new Error("no contract migration");
const before = readdirSync(migrations)
  .filter((d) => /^\d{14}_/.test(d) && d < contractDir)
  .sort();
const contractSql = readFileSync(path.join(migrations, contractDir, "migration.sql"), "utf8");

const testUrl = process.env.TEST_DATABASE_URL as string;
const name = `${new URL(testUrl).pathname.slice(1)}_contract`;
const urlOf = (db: string) => {
  const url = new URL(testUrl);
  url.pathname = `/${db}`;
  return url.toString();
};

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: urlOf("postgres") });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// One database for the file, migrated up to the contract step. A refused contract migration
// leaves it as it was (that is what the refusal tests prove), so each test only empties its rows;
// the test that lets the migration through runs last.
let db: pg.Client;
beforeAll(async () => {
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${name}"`);
  db = new pg.Client({ connectionString: urlOf(name) });
  await db.connect();
  for (const dir of before) {
    await db.query(readFileSync(path.join(migrations, dir, "migration.sql"), "utf8"));
  }
}, 120_000);
// Dropping a database waits on a checkpoint, which takes a while when the whole suite is running.
afterAll(async () => {
  await db?.end();
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}, 120_000);
beforeEach(async () => {
  await db.query(
    `TRUNCATE shipping_label_packages, shipping_labels, shipping_rates, rate_set_packages,
       rate_sets, carrier_services, shipping_carriers, packages, orders, zones CASCADE`,
  );
});

/**
 * An order with two boxes, as release 1 leaves it: each box rated (old `package_id`; a trigger puts
 * the rate in the box's single set), box 1 on an ACTIVE label pushed to Woo, box 2 on a VOIDED one.
 */
async function seed() {
  const one = async <T>(sql: string, params: unknown[] = []) =>
    (await db.query(sql, params)).rows[0] as T;
  const zone = await one<{ id: string }>(
    `INSERT INTO zones (id, name, position, stage_order, shipping_mode, updated_at)
     VALUES (gen_random_uuid(), 'Main', 0, 'PICK_PACK_QA', 'CARRIER_LABELS', now()) RETURNING id`,
  );
  const order = await one<{ id: string }>(
    `INSERT INTO orders (id, zone_id, woo_order_id, number, woo_status, currency, customer_name,
       shipping_address, billing_address, total_cents, ordered_at, woo_modified_at, synced_at,
       raw_payload, updated_at)
     VALUES (gen_random_uuid(), $1, 1, '1001', 'processing', 'USD', 'Ann', '{}', '{}', 2500, now(),
       now(), now(), '{}', now()) RETURNING id`,
    [zone.id],
  );
  const boxes = (
    await db.query<{ id: string }>(
      `INSERT INTO packages (id, order_id, number, updated_at)
       SELECT gen_random_uuid(), $1, n, now() FROM generate_series(1, 2) n RETURNING id`,
      [order.id],
    )
  ).rows.map((r) => r.id);
  const carrier = await one<{ id: string }>(
    `INSERT INTO shipping_carriers (id, provider, external_id, code, name, updated_at)
     VALUES (gen_random_uuid(), 'SHIPSTATION', 'se-1', 'usps', 'USPS', now()) RETURNING id`,
  );
  const service = await one<{ id: string }>(
    `INSERT INTO carrier_services (id, carrier_id, code, name, domestic, international, updated_at)
     VALUES (gen_random_uuid(), $1, 'usps_ground_advantage', 'Ground', true, false, now()) RETURNING id`,
    [carrier.id],
  );
  const rates: string[] = [];
  for (const box of boxes) {
    const rate = await one<{ id: string }>(
      `INSERT INTO shipping_rates (id, package_id, provider, carrier_id, service_id, carrier_code,
         service_code, service_name, amount_cents, currency, selected)
       VALUES (gen_random_uuid(), $1, 'SHIPSTATION', $2, $3, 'usps', 'usps_ground_advantage',
         'Ground', 650, 'USD', true) RETURNING id`,
      [box, carrier.id, service.id],
    );
    rates.push(rate.id);
  }
  const label = (box: string, status: string, tracking: string, woo: string | null) =>
    one<{ id: string }>(
      `INSERT INTO shipping_labels (id, package_id, status, provider, idempotency_key, carrier_code,
         service_code, currency, tracking_number, woo_tracking_id, updated_at)
       VALUES (gen_random_uuid(), $1, $2::label_status, 'SHIPSTATION', gen_random_uuid()::text,
         'usps', 'usps_ground_advantage', 'USD', $3, $4, now()) RETURNING id`,
      [box, status, tracking, woo],
    );
  const active = await label(boxes[0] as string, "ACTIVE", "1Z1", "w-1");
  const voided = await label(boxes[1] as string, "VOIDED", "1Z2", null);
  return { orderId: order.id, boxes, rates, labels: [active.id, voided.id] };
}

const columns = async () =>
  (
    await db.query<{ column: string }>(
      `SELECT table_name || '.' || column_name AS column FROM information_schema.columns
       WHERE (table_name, column_name) IN (('shipping_rates', 'package_id'),
         ('shipping_labels', 'package_id'), ('shipping_labels', 'woo_tracking_id'))
       ORDER BY 1`,
    )
  ).rows.map((r) => r.column);
const oldColumns = [
  "shipping_labels.package_id",
  "shipping_labels.woo_tracking_id",
  "shipping_rates.package_id",
];

/** Gaps the last backfill fills, on box 2: its rate out of its set, its label without order or links. */
async function leaveGaps(s: Awaited<ReturnType<typeof seed>>) {
  await db.query(`UPDATE shipping_rates SET rate_set_id = NULL WHERE id = $1`, [s.rates[1]]);
  await db.query(`DELETE FROM shipping_label_packages WHERE label_id = $1`, [s.labels[1]]);
  await db.query(`UPDATE shipping_labels SET order_id = NULL WHERE id = $1`, [s.labels[1]]);
}

/**
 * A grouping as release 1 writes it: boxes 3 and 4 quoted together (set "3+4", its rate also
 * carrying the old `package_id` = box 3) and bought on one ACTIVE label (old `package_id` = box 3,
 * so the trigger writes link 1; link 2 inserted by the purchase), each box with its own tracking
 * number and Woo id, the label's old columns matching box 3's.
 */
async function seedGroup(s: Awaited<ReturnType<typeof seed>>) {
  const one = async <T>(sql: string, params: unknown[] = []) =>
    (await db.query(sql, params)).rows[0] as T;
  const [three, four] = (
    await db.query<{ id: string }>(
      `INSERT INTO packages (id, order_id, number, updated_at)
       SELECT gen_random_uuid(), $1, n, now() FROM generate_series(3, 4) n RETURNING id`,
      [s.orderId],
    )
  ).rows.map((r) => r.id) as [string, string];
  const set = await one<{ id: string }>(
    `INSERT INTO rate_sets (id, order_id, generation, key, rates_status, updated_at)
     VALUES (gen_random_uuid(), $1, 1, '3+4', 'READY', now()) RETURNING id`,
    [s.orderId],
  );
  await db.query(
    `INSERT INTO rate_set_packages (rate_set_id, package_id) VALUES ($1, $2), ($1, $3)`,
    [set.id, three, four],
  );
  const rate = await one<{ id: string }>(
    `INSERT INTO shipping_rates (id, package_id, rate_set_id, provider, carrier_id, service_id,
       carrier_code, service_code, service_name, amount_cents, currency, selected)
     SELECT gen_random_uuid(), $1, $2, provider, carrier_id, service_id, carrier_code, service_code,
       service_name, 1100, currency, true FROM shipping_rates LIMIT 1 RETURNING id`,
    [three, set.id],
  );
  const label = await one<{ id: string }>(
    `INSERT INTO shipping_labels (id, package_id, status, provider, idempotency_key, carrier_code,
       service_code, currency, tracking_number, woo_tracking_id, updated_at)
     VALUES (gen_random_uuid(), $1, 'ACTIVE', 'SHIPSTATION', gen_random_uuid()::text, 'usps',
       'usps_ground_advantage', 'USD', '1Z3', 'w-3', now()) RETURNING id`,
    [three],
  );
  await db.query(
    `INSERT INTO shipping_label_packages (label_id, package_id, position, tracking_number,
       woo_tracking_id) VALUES ($1, $2, 2, '1Z4', 'w-4')`,
    [label.id, four],
  );
  return { boxes: [three, four], set: set.id, rate: rate.id, label: label.id };
}

describe("the contract migration", () => {
  // Each a bug in release 1's double writes, on box 1's rows (box 2's are the backfill's gaps).
  it.each([
    [
      "a rate in a set that doesn't hold its package",
      `UPDATE shipping_rates SET selected = false, rate_set_id =
         (SELECT rate_set_id FROM rate_set_packages WHERE package_id = $2) WHERE package_id = $1`,
      /1 rate\(s\) without a rate set, 0 package label\(s\) without a link row, 0 link row\(s\)/,
    ],
    [
      "a package label whose link is for another package",
      `UPDATE shipping_label_packages SET package_id = $2 WHERE package_id = $1`,
      /0 rate\(s\) without a rate set, 1 package label\(s\) without a link row, 0 link row\(s\)/,
    ],
    [
      "a link whose tracking number differs",
      `UPDATE shipping_label_packages SET tracking_number = 'other' WHERE package_id = $1`,
      /0 package label\(s\) without a link row, 1 link row\(s\) out of step/,
    ],
    [
      "a link whose Woo tracking id differs",
      `UPDATE shipping_label_packages SET woo_tracking_id = NULL WHERE package_id = $1`,
      /0 package label\(s\) without a link row, 1 link row\(s\) out of step/,
    ],
  ])(
    "refuses with %s, rolling back the backfill and dropping nothing",
    async (_c, corrupt, message) => {
      const s = await seed();
      await leaveGaps(s);
      const [one, two] = s.boxes;
      await db.query(corrupt, corrupt.includes("$2") ? [one, two] : [one]);

      await expect(db.query(contractSql)).rejects.toThrow(message);

      expect(await columns()).toEqual(oldColumns);
      // The whole file was one transaction: the backfill's rows went with it.
      const gaps = await db.query(
        `SELECT (SELECT rate_set_id FROM shipping_rates WHERE id = $1) AS rate_set,
         (SELECT order_id FROM shipping_labels WHERE id = $2) AS owner,
         (SELECT count(*)::int FROM shipping_label_packages WHERE label_id = $2) AS links,
         (SELECT count(*)::int FROM pg_proc WHERE proname = 'shipment_plans_backfill') AS backfill`,
        [s.rates[1], s.labels[1]],
      );
      expect(gaps.rows[0]).toEqual({ rate_set: null, owner: null, links: 0, backfill: 1 });
    },
  );

  it("backfills a last time, then drops the old columns and the double writes", async () => {
    const s = await seed();
    await leaveGaps(s);
    const group = await seedGroup(s);

    await db.query(contractSql);

    expect(await columns()).toEqual([]);
    const rates = await db.query(
      `SELECT r.id FROM shipping_rates r JOIN rate_set_packages m ON m.rate_set_id = r.rate_set_id
       ORDER BY m.package_id`,
    );
    // Box 1's and box 2's single rates, and the grouping's rate once per box of its set.
    expect(rates.rows).toHaveLength(4);
    const groupRate = await db.query(`SELECT rate_set_id FROM shipping_rates WHERE id = $1`, [
      group.rate,
    ]);
    expect(groupRate.rows).toEqual([{ rate_set_id: group.set }]);
    const groupLinks = await db.query(
      `SELECT package_id, position, tracking_number, woo_tracking_id, live
       FROM shipping_label_packages WHERE label_id = $1 ORDER BY position`,
      [group.label],
    );
    expect(groupLinks.rows).toEqual([
      {
        package_id: group.boxes[0],
        position: 1,
        tracking_number: "1Z3",
        woo_tracking_id: "w-3",
        live: true,
      },
      {
        package_id: group.boxes[1],
        position: 2,
        tracking_number: "1Z4",
        woo_tracking_id: "w-4",
        live: true,
      },
    ]);
    const links = await db.query(
      `SELECT l.id, l.order_id, lp.package_id, lp.position, lp.tracking_number, lp.woo_tracking_id,
         lp.live
       FROM shipping_labels l JOIN shipping_label_packages lp ON lp.label_id = l.id`,
    );
    expect(links.rows).toEqual(
      expect.arrayContaining([
        {
          id: s.labels[0],
          order_id: s.orderId,
          package_id: s.boxes[0],
          position: 1,
          tracking_number: "1Z1",
          woo_tracking_id: "w-1",
          live: true,
        },
        {
          id: s.labels[1],
          order_id: s.orderId,
          package_id: s.boxes[1],
          position: 1,
          tracking_number: "1Z2",
          woo_tracking_id: null,
          live: false,
        },
      ]),
    );
    const left = await db.query(
      `SELECT proname FROM pg_proc WHERE proname LIKE 'shipment_plans_%'
       UNION ALL SELECT tgname FROM pg_trigger WHERE tgname LIKE 'shipment_plans_%'`,
    );
    expect(left.rows).toEqual([]);
    // The owner check is the new one: an order or a return, exactly one.
    await expect(
      db.query(`UPDATE shipping_labels SET order_id = NULL WHERE id = $1`, [s.labels[0]]),
    ).rejects.toThrow(/shipping_labels_one_owner/);
  });
});
