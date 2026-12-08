import type { Db, LabelStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder, createRate } from "../../test/factories";
import { fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { createMemoryStorage } from "../adapters/storage/memory";
import { completeQaWithLabels } from "../qa/complete";
import { purchaseLabels } from "../qa/purchase";

// SPEC-shipment-plans "Model and constraints" and "Rollout", expand step (#338): rate sets and
// label links beside the old per-package columns, kept in step by the database, and a re-runnable
// backfill.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'labels.purchase'`);
});

const liveStatuses: LabelStatus[] = ["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"];
const allStatuses: LabelStatus[] = [...liveStatuses, "PURCHASE_FAILED", "VOIDED", "WRITTEN_OFF"];

let seq = 0;
async function label(packageId: string, status: LabelStatus, extra: Record<string, unknown> = {}) {
  seq += 1;
  return db.shippingLabel.create({
    data: {
      packageId,
      status,
      provider: "SHIPSTATION",
      idempotencyKey: `expand-${seq}-${Math.random()}`,
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      currency: "USD",
      ...extra,
    },
  });
}

const linksOf = (labelId: string) =>
  db.shippingLabelPackage.findMany({ where: { labelId }, orderBy: { position: "asc" } });

describe("old-form writes get the new form", () => {
  it("puts a rate written with only a package in that package's single-package rate set", async () => {
    const { order, packages } = await createOrder(db, {
      packages: [{ rates: [{ selected: true }, {}] }, { rates: [{}] }],
    });
    const [one, two] = packages;

    const sets = await db.rateSet.findMany({
      where: { orderId: order.id },
      include: { packages: true, rates: true },
      orderBy: { key: "asc" },
    });
    expect(sets.map((s) => [s.key, s.packages.map((p) => p.packageId), s.rates.length])).toEqual([
      ["1", [one?.id], 2],
      ["2", [two?.id], 1],
    ]);
  });

  it("gives a package label its order and a link row that follows its tracking and Woo ids", async () => {
    const { order, packages } = await createOrder(db, { packages: [{}] });
    const pkg = packages[0]?.id as string;
    const created = await label(pkg, "PURCHASING");

    expect(created.orderId).toBe(order.id);
    expect(await linksOf(created.id)).toMatchObject([
      { packageId: pkg, position: 1, trackingNumber: null, live: true },
    ]);

    await db.shippingLabel.update({
      where: { id: created.id },
      data: { status: "ACTIVE", trackingNumber: "1Z1" },
    });
    await db.shippingLabel.update({ where: { id: created.id }, data: { wooTrackingId: "w-1" } });
    expect(await linksOf(created.id)).toMatchObject([
      { trackingNumber: "1Z1", wooTrackingId: "w-1", live: true },
    ]);
  });

  it("leaves return labels without an order or links", async () => {
    // A return label has no package: nothing to link.
    const { order } = await createOrder(db, { packages: [{}] });
    const ret = await db.returnRequest.create({
      data: { orderId: order.id, rmaNumber: "RMA-1", reason: "damaged" },
    });
    const created = await db.shippingLabel.create({
      data: {
        returnId: ret.id,
        status: "ACTIVE",
        provider: "SHIPSTATION",
        idempotencyKey: "return-1",
        carrierCode: "usps",
        serviceCode: "usps_ground_advantage",
        currency: "USD",
      },
    });
    expect(created.orderId).toBeNull();
    expect(await linksOf(created.id)).toEqual([]);
  });
});

describe("live flag", () => {
  it.each(allStatuses)("follows the label into %s in the same statement", async (to) => {
    const { packages } = await createOrder(db, { packages: [{}] });
    const from: LabelStatus = to === "PURCHASING" ? "ACTIVE" : "PURCHASING";
    const created = await label(packages[0]?.id as string, from);

    // One raw statement: nothing in core runs between the status change and the flag.
    await db.$executeRaw`UPDATE shipping_labels SET status = ${to}::label_status WHERE id = ${created.id}::uuid`;

    expect((await linksOf(created.id))[0]?.live).toBe(liveStatuses.includes(to));
  });

  it("can't be set apart from the label's status", async () => {
    const { packages } = await createOrder(db, { packages: [{}] });
    const created = await label(packages[0]?.id as string, "VOIDED");
    await db.shippingLabelPackage.updateMany({
      where: { labelId: created.id },
      data: { live: true },
    });
    expect((await linksOf(created.id))[0]?.live).toBe(false);
  });
});

describe("hand-written constraints", () => {
  it("refuses a second selected rate in a rate set", async () => {
    const { packages } = await createOrder(db, { packages: [{ rates: [{ selected: true }] }] });
    const pkg = packages[0]?.id as string;
    const set = await db.rateSet.findFirstOrThrow({
      where: { packages: { some: { packageId: pkg } } },
    });
    // A second package's rate in the same set, so the old per-package index can't be what refuses it.
    const { packages: others } = await createOrder(db, { packages: [{}] });
    await expect(
      createRate(db, others[0]?.id as string, { rateSetId: set.id, selected: true }),
    ).rejects.toThrow(/shipping_rates_one_selected_per_set|Unique constraint/);
  });

  it("refuses a second live link covering a package", async () => {
    const { packages } = await createOrder(db, { packages: [{}, {}] });
    const [one, two] = packages.map((p) => p.id);
    await label(one as string, "ACTIVE");
    const other = await label(two as string, "ACTIVE");
    await expect(
      db.shippingLabelPackage.create({
        data: { labelId: other.id, packageId: one as string, position: 2 },
      }),
    ).rejects.toThrow(/shipping_label_packages_one_live_per_package|Unique constraint/);

    // A dead label's link doesn't count.
    const dead = await label(two as string, "VOIDED");
    await db.shippingLabelPackage.create({
      data: { labelId: dead.id, packageId: one as string, position: 2 },
    });
  });

  it("refuses a label for both an order and a return", async () => {
    const { order, packages } = await createOrder(db, { packages: [{}] });
    const ret = await db.returnRequest.create({
      data: { orderId: order.id, rmaNumber: "RMA-2", reason: "damaged" },
    });
    const created = await label(packages[0]?.id as string, "ACTIVE");
    await expect(
      db.$executeRaw`UPDATE shipping_labels SET package_id = NULL, return_id = ${ret.id}::uuid WHERE id = ${created.id}::uuid`,
    ).rejects.toThrow(/shipping_labels_order_or_return/);
  });

  it("keeps the init migration's hand-written constraints", async () => {
    const indexes = await db.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE indexname IN (
        'shipping_labels_one_live_per_package', 'shipping_rates_one_selected_per_package',
        'shipping_rates_one_selected_per_set', 'shipping_label_packages_one_live_per_package')
      ORDER BY indexname`;
    const checks = await db.$queryRaw<{ conname: string }[]>`
      SELECT conname FROM pg_constraint WHERE conname IN (
        'shipping_labels_one_owner', 'settings_singleton', 'notes_single_target')
      ORDER BY conname`;
    expect(indexes.map((i) => i.indexname)).toEqual([
      "shipping_label_packages_one_live_per_package",
      "shipping_labels_one_live_per_package",
      "shipping_rates_one_selected_per_package",
      "shipping_rates_one_selected_per_set",
    ]);
    expect(checks.map((c) => c.conname)).toEqual([
      "notes_single_target",
      "settings_singleton",
      "shipping_labels_one_owner",
    ]);
  });
});

describe("label purchase", () => {
  it("writes a link row with its tracking number beside the old columns", async () => {
    const built = await verifiedQaOrder(db, 2);
    await completeQaWithLabels(db, built.qa, {
      orderId: built.order.id,
      expectedVersion: built.order.version,
    });
    await purchaseLabels(
      db,
      { providers: [fakeProvider()], storage: createMemoryStorage() },
      { orderId: built.order.id, requestedById: built.qa.userId },
    );

    const labels = await db.shippingLabel.findMany({
      include: { packages: true },
      orderBy: { createdAt: "asc" },
    });
    expect(labels).toHaveLength(2);
    for (const l of labels) {
      expect(l.status).toBe("ACTIVE");
      expect(l.packageId).not.toBeNull();
      expect(l.trackingNumber).toBeTruthy();
      expect(l.orderId).toBe(built.order.id);
      expect(l.packages).toEqual([
        {
          labelId: l.id,
          packageId: l.packageId,
          position: 1,
          trackingNumber: l.trackingNumber,
          wooTrackingId: null,
          live: true,
        },
      ]);
    }
  });
});

describe("backfill", () => {
  /** Takes the database back to before the migration's new-form rows existed. */
  async function forgetNewForm() {
    await db.$executeRaw`UPDATE shipping_rates SET rate_set_id = NULL`;
    await db.$executeRaw`DELETE FROM rate_sets`;
    await db.$executeRaw`DELETE FROM shipping_label_packages`;
    await db.$executeRaw`UPDATE shipping_labels SET order_id = NULL`;
  }
  const backfill = () => db.$executeRaw`SELECT shipment_plans_backfill()`;

  async function counts() {
    const [row] = await db.$queryRaw<{ sets: number; members: number; links: number }[]>`
      SELECT (SELECT count(*)::int FROM rate_sets) AS sets,
             (SELECT count(*)::int FROM rate_set_packages) AS members,
             (SELECT count(*)::int FROM shipping_label_packages) AS links`;
    return row;
  }

  /** A single-box order and a multi-box one, with rates and labels of every status. */
  async function seeded() {
    const single = await createOrder(db, {
      packages: [{ rates: [{ selected: true }, {}] }],
    });
    const multi = await createOrder(db, {
      packages: [{ rates: [{ selected: true }] }, { rates: [{}, { selected: true }] }, {}],
    });
    const [m1, m2, m3] = multi.packages.map((p) => p.id as string);
    await label(single.packages[0]?.id as string, "ACTIVE", {
      trackingNumber: "T-single",
      wooTrackingId: "w-single",
    });
    // Each dead status beside a live one, as a repacked package would have.
    await label(m1 as string, "PURCHASING");
    await label(m1 as string, "PURCHASE_FAILED");
    await label(m2 as string, "VOID_REQUESTED", { trackingNumber: "T-m2" });
    await label(m2 as string, "VOIDED", { trackingNumber: "T-m2-old" });
    await label(m3 as string, "VOID_REJECTED", { trackingNumber: "T-m3" });
    await label(m3 as string, "WRITTEN_OFF", { trackingNumber: "T-m3-old" });
    return { single, multi };
  }

  it("matches the old columns on single-box and multi-box orders", async () => {
    await seeded();
    await forgetNewForm();
    await backfill();

    const rates = await db.shippingRate.findMany({
      include: { package: true, rateSet: { include: { packages: true } } },
    });
    expect(rates.length).toBe(5);
    for (const r of rates) {
      expect(r.rateSet).toMatchObject({
        orderId: r.package.orderId,
        key: String(r.package.number),
        ratesStatus: r.package.ratesStatus,
        packages: [{ packageId: r.packageId }],
      });
    }
    // One selected rate per set, as there was per package.
    const selected = rates.filter((r) => r.selected).map((r) => r.rateSetId);
    expect(new Set(selected).size).toBe(selected.length);

    const labels = await db.shippingLabel.findMany({ include: { packages: true, package: true } });
    expect(labels.length).toBe(7);
    for (const l of labels) {
      expect(l.orderId).toBe(l.package?.orderId);
      expect(l.packages).toEqual([
        {
          labelId: l.id,
          packageId: l.packageId,
          position: 1,
          trackingNumber: l.trackingNumber,
          wooTrackingId: l.wooTrackingId,
          live: liveStatuses.includes(l.status),
        },
      ]);
    }
    // PURCHASING is backfilled too, so reconcile finds it after a restart.
    expect(labels.filter((l) => l.status === "PURCHASING")[0]?.packages[0]?.live).toBe(true);
  });

  it("creates only missing rows: running it twice adds nothing", async () => {
    await seeded();
    await forgetNewForm();
    await backfill();
    const once = await counts();
    await backfill();
    expect(await counts()).toEqual(once);
    expect(once).toEqual({ sets: 3, members: 3, links: 7 });
  });

  it("fills in what's missing when it stopped halfway", async () => {
    await seeded();
    const full = await counts();
    await db.$executeRaw`DELETE FROM shipping_label_packages WHERE tracking_number = 'T-m2'`;
    await backfill();
    expect(await counts()).toEqual(full);
  });
});
