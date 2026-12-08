import type { Db, LabelStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder, createRate } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import { fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { createMemoryStorage } from "../adapters/storage/memory";
import { completeQaWithLabels } from "../qa/complete";
import { purchaseLabels } from "../qa/purchase";

// SPEC-shipment-plans "Model and constraints": rates in rate sets, labels owned by an order (or a
// return) and covering packages through link rows whose `live` the database keeps. The contract
// migration (#347) left only this form; its own abort check is in shipment-plans-contract.test.ts.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'labels.purchase'`);
});

const liveStatuses: LabelStatus[] = ["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"];
const allStatuses: LabelStatus[] = [...liveStatuses, "PURCHASE_FAILED", "VOIDED", "WRITTEN_OFF"];

async function label(packageId: string, status: LabelStatus) {
  const { orderId } = await db.package.findUniqueOrThrow({ where: { id: packageId } });
  return createLinkedLabel(db, { orderId, packageIds: [packageId], status });
}

const linksOf = (labelId: string) =>
  db.shippingLabelPackage.findMany({ where: { labelId }, orderBy: { position: "asc" } });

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
    await expect(createRate(db, pkg, { rateSetId: set.id, selected: true })).rejects.toThrow(
      /shipping_rates_one_selected_per_set|Unique constraint/,
    );
  });

  it("lets each rate set of a box hold a selected rate", async () => {
    const { order, packages } = await createOrder(db, {
      packages: [{ rates: [{ selected: true }] }, { rates: [{ selected: true }] }],
    });
    const [one, two] = packages;
    const group = await db.rateSet.create({
      data: {
        orderId: order.id,
        generation: 0,
        key: "1+2",
        packages: { create: [{ packageId: one?.id as string }, { packageId: two?.id as string }] },
      },
    });
    await expect(
      createRate(db, one?.id as string, { rateSetId: group.id, selected: true }),
    ).resolves.toMatchObject({ rateSetId: group.id, selected: true });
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

  it("refuses a label for both an order and a return, or for neither", async () => {
    const { order, packages } = await createOrder(db, { packages: [{}] });
    const ret = await db.returnRequest.create({
      data: { orderId: order.id, rmaNumber: "RMA-2", reason: "damaged" },
    });
    const created = await label(packages[0]?.id as string, "ACTIVE");
    await expect(
      db.$executeRaw`UPDATE shipping_labels SET return_id = ${ret.id}::uuid WHERE id = ${created.id}::uuid`,
    ).rejects.toThrow(/shipping_labels_one_owner/);
    await expect(
      db.$executeRaw`UPDATE shipping_labels SET order_id = NULL WHERE id = ${created.id}::uuid`,
    ).rejects.toThrow(/shipping_labels_one_owner/);
  });

  it("has only the new forms: the per-package constraints, double writes and backfill are gone", async () => {
    const indexes = await db.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE indexname IN (
        'shipping_labels_one_live_per_package', 'shipping_rates_one_selected_per_package',
        'shipping_rates_one_selected_per_set', 'shipping_label_packages_one_live_per_package')
      ORDER BY indexname`;
    const checks = await db.$queryRaw<{ conname: string }[]>`
      SELECT conname FROM pg_constraint WHERE conname IN (
        'shipping_labels_one_owner', 'shipping_labels_order_or_return', 'settings_singleton',
        'notes_single_target')
      ORDER BY conname`;
    const functions = await db.$queryRaw<{ proname: string }[]>`
      SELECT proname FROM pg_proc
      WHERE proname LIKE 'shipment_plans_%' OR proname IN ('label_status_live',
        'shipping_label_packages_set_live', 'shipping_labels_sync_live')
      ORDER BY proname`;
    const columns = await db.$queryRaw<{ column: string }[]>`
      SELECT table_name || '.' || column_name AS column FROM information_schema.columns
      WHERE (table_name, column_name) IN (('shipping_rates', 'package_id'),
        ('shipping_labels', 'package_id'), ('shipping_labels', 'woo_tracking_id'))`;

    expect(indexes.map((i) => i.indexname)).toEqual([
      "shipping_label_packages_one_live_per_package",
      "shipping_rates_one_selected_per_set",
    ]);
    expect(checks.map((c) => c.conname)).toEqual([
      "notes_single_target",
      "settings_singleton",
      "shipping_labels_one_owner",
    ]);
    expect(functions.map((f) => f.proname)).toEqual([
      "label_status_live",
      "shipping_label_packages_set_live",
      "shipping_labels_sync_live",
    ]);
    expect(columns).toEqual([]);
  });
});

describe("label purchase", () => {
  it("writes a label per shipment for the order, with a link row holding each box's tracking", async () => {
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
    expect(labels.flatMap((l) => l.packages.map((p) => p.packageId)).sort()).toEqual(
      built.packages.map((p) => p.id).sort(),
    );
    for (const l of labels) {
      expect(l).toMatchObject({ status: "ACTIVE", orderId: built.order.id, returnId: null });
      expect(l.trackingNumber).toBeTruthy();
      expect(l.packages).toEqual([
        {
          labelId: l.id,
          packageId: expect.any(String),
          position: 1,
          trackingNumber: l.trackingNumber,
          wooTrackingId: null,
          live: true,
        },
      ]);
    }
  });
});
