import type { Db, LabelStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createCarrierService, createOrder, createRate } from "../../test/factories";

// The provider-neutral shipping schema (SPEC-carriers "Schema changes"). Its hand-written rate and
// label constraints, in their rate-set and label-link forms (SPEC-shipment-plans "Model and
// constraints"), are each proven here.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

async function onePackage() {
  const { order, packages } = await createOrder(db, { status: "QA", packages: [{}] });
  const pkg = packages[0];
  if (!pkg) throw new Error("no package");
  return { order, pkg };
}

/** A label for an order (covering `packageId`, if given) or a return, or for both or neither. */
function label(
  owner: { orderId?: string; packageId?: string; returnId?: string },
  status: LabelStatus = "ACTIVE",
) {
  return db.shippingLabel.create({
    data: {
      orderId: owner.orderId ?? null,
      returnId: owner.returnId ?? null,
      ...(owner.packageId && { packages: { create: { packageId: owner.packageId, position: 1 } } }),
      status,
      provider: "SHIPSTATION",
      idempotencyKey: crypto.randomUUID(),
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      currency: "USD",
    },
  });
}

describe("hand-written rate and label constraints", () => {
  it("allows at most one selected rate per package's rate set", async () => {
    const { pkg } = await onePackage();
    await createRate(db, pkg.id, { selected: true });
    await createRate(db, pkg.id, { selected: false });
    await expect(createRate(db, pkg.id, { selected: true })).rejects.toThrow();
  });

  it("allows at most one live label per package", async () => {
    const { order, pkg } = await onePackage();
    const owner = { orderId: order.id, packageId: pkg.id };
    await label(owner, "VOIDED");
    await label(owner, "ACTIVE");
    await expect(label(owner, "PURCHASING")).rejects.toThrow(
      /shipping_label_packages_one_live_per_package|Unique constraint/,
    );
  });

  it("puts a label on exactly one of an order or a return", async () => {
    const { order } = await onePackage();
    const ret = await db.returnRequest.create({
      data: { orderId: order.id, rmaNumber: "RMA-1", reason: "Damaged" },
    });
    await expect(label({})).rejects.toThrow(/shipping_labels_one_owner/);
    await expect(label({ orderId: order.id, returnId: ret.id })).rejects.toThrow(
      /shipping_labels_one_owner/,
    );
    await expect(label({ returnId: ret.id })).resolves.toMatchObject({ returnId: ret.id });
    await expect(label({ orderId: order.id })).resolves.toMatchObject({ orderId: order.id });
  });
});

describe("provider-neutral shipping tables", () => {
  it("keys carriers by provider and external id", async () => {
    await db.shippingCarrier.create({
      data: { provider: "SHIPSTATION", externalId: "se-1", code: "usps", name: "USPS" },
    });
    await db.shippingCarrier.create({
      data: { provider: "BRIDGE_SOURCE", externalId: "se-1", code: "usps", name: "USPS" },
    });
    await expect(
      db.shippingCarrier.create({
        data: { provider: "SHIPSTATION", externalId: "se-1", code: "usps", name: "Again" },
      }),
    ).rejects.toThrow();
  });

  it("gives a service provider data and no missing date by default", async () => {
    const { carrier, service } = await createCarrierService(db);
    expect(carrier.missingSince).toBeNull();
    expect(service).toMatchObject({ providerData: {}, missingSince: null });
  });

  it("ties a rate to its provider, carrier and service, with an optional rate id", async () => {
    const { pkg } = await onePackage();
    const rate = await createRate(db, pkg.id, { providerRateId: null });
    const loaded = await db.shippingRate.findUniqueOrThrow({
      where: { id: rate.id },
      include: { carrier: true, service: true },
    });
    expect(loaded).toMatchObject({ provider: "SHIPSTATION", providerRateId: null });
    expect(loaded.service.carrierId).toBe(loaded.carrier.id);
  });

  it("keeps a carrier with rates from being deleted", async () => {
    const { pkg } = await onePackage();
    const rate = await createRate(db, pkg.id);
    await expect(db.shippingCarrier.delete({ where: { id: rate.carrierId } })).rejects.toThrow();
  });

  it("makes a label id unique per provider", async () => {
    const { order, pkg } = await onePackage();
    const a = await label({ orderId: order.id, packageId: pkg.id }, "VOIDED");
    const b = await label({ orderId: order.id, packageId: pkg.id }, "VOIDED");
    await db.shippingLabel.update({ where: { id: a.id }, data: { providerLabelId: "L1" } });
    await expect(
      db.shippingLabel.update({ where: { id: b.id }, data: { providerLabelId: "L1" } }),
    ).rejects.toThrow();
    await db.shippingLabel.update({
      where: { id: b.id },
      data: { provider: "BRIDGE_SOURCE", providerLabelId: "L1", storageKey: "labels/b.pdf" },
    });
  });

  it("makes a manifest id unique per provider", async () => {
    const { carrier } = await createCarrierService(db);
    const manifest = (provider: "SHIPSTATION" | "BRIDGE_SOURCE") =>
      db.manifest.create({
        data: { carrierId: carrier.id, provider, providerManifestId: "M1", shipDate: new Date() },
      });
    await manifest("SHIPSTATION");
    await manifest("BRIDGE_SOURCE");
    await expect(manifest("SHIPSTATION")).rejects.toThrow();
  });

  it("starts packages with no rates and orders with an unchecked ship-to", async () => {
    const { order, pkg } = await onePackage();
    expect(pkg).toMatchObject({ ratesStatus: "NONE", ratesFetchedAt: null, rateErrors: [] });
    expect(order).toMatchObject({
      shipTo: null,
      shipToOriginal: null,
      shipToStatus: "UNCHECKED",
      shipToMessages: [],
      shipToCheckedAt: null,
      rateGeneration: 0,
    });
  });

  it("has one account per provider, disabled with empty config", async () => {
    const account = await db.shippingProviderAccount.create({ data: { provider: "SHIPSTATION" } });
    expect(account).toMatchObject({
      enabled: false,
      credentialsEnc: null,
      config: {},
      lastCheckedAt: null,
      lastErrorKey: null,
    });
    await expect(
      db.shippingProviderAccount.create({ data: { provider: "SHIPSTATION" } }),
    ).rejects.toThrow();
  });

  it("keeps no ShipStation column: the key moved to its provider account", async () => {
    const rows = await db.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name ILIKE '%shipstation%'`;
    expect(rows).toEqual([]);
  });
});
