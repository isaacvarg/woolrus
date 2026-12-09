import type { Db, ShippingRate } from "@woolrus/db";
import { Prisma } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createFakeShippingProvider } from "../adapters/shipping/fake";
import type { Actor } from "../permissions";
import { loadSettings } from "../settings/service";
import { fetchGroupRates } from "./groups";
import { fetchRates, getOrderShipping } from "./rates";

// SPEC-carriers "Dev data": the seed creates both provider accounts (disabled) and, with
// SHIPPING_PROVIDERS=fake, rates the demo QA orders from both fakes. The seed can't call core, so
// it writes what the fakes would answer; these tests hold it to the real fakes.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let qa: Actor;
beforeEach(async () => {
  await resetDb(db);
  qa = await createActor(db, ["QA"]);
});

const qaOrders = () => db.order.findMany({ where: { status: "QA" }, orderBy: { number: "asc" } });

/** What a rate fetch decides, without the parts that depend on when or which run it was. */
async function fetched(orderId: string) {
  const order = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      packages: { orderBy: { number: "asc" } },
      rateSets: {
        orderBy: { key: "asc" },
        include: { packages: true, rates: { orderBy: byPrice } },
      },
    },
  });
  return {
    plansStatus: order.plansStatus,
    rateSets: order.rateSets.map((s) => [s.key, s.ratesStatus, s.rateErrors]),
    // Groupings' rates; each box's own are listed on the box.
    groupRates: order.rateSets
      .filter((s) => s.packages.length > 1)
      .map((s) => [s.key, s.rates.map(rateFields)]),
    shipTo: order.shipTo,
    shipToOriginal: order.shipToOriginal,
    shipToStatus: order.shipToStatus,
    shipToMessages: order.shipToMessages,
    packages: order.packages.map((pkg) => ({
      ratesStatus: pkg.ratesStatus,
      rateErrors: pkg.rateErrors,
      rates: (
        order.rateSets.find((s) => s.packages.length === 1 && s.packages[0]?.packageId === pkg.id)
          ?.rates ?? []
      ).map(rateFields),
    })),
  };
}

const byPrice = [
  { amountCents: "asc" },
  { provider: "asc" },
  { serviceCode: "asc" },
] satisfies Prisma.ShippingRateOrderByWithRelationInput[];

function rateFields(r: ShippingRate) {
  return {
    provider: r.provider,
    carrierId: r.carrierId,
    serviceId: r.serviceId,
    // The fake's rate ids end in a per-quote part, as ShipStation's are unique per quote.
    providerRateId: r.providerRateId?.split(":").slice(0, 4).join(":") ?? null,
    carrierCode: r.carrierCode,
    serviceCode: r.serviceCode,
    serviceName: r.serviceName,
    amountCents: r.amountCents,
    currency: r.currency,
    deliveryDays: r.deliveryDays,
    guaranteed: r.guaranteed,
    trackable: r.trackable,
    selected: r.selected,
  };
}

describe("demo shipping data", () => {
  it("creates both provider accounts, disabled and without credentials", async () => {
    await seedDemoOrders(db);

    const accounts = await db.shippingProviderAccount.findMany({ orderBy: { provider: "asc" } });
    expect(accounts.map((a) => [a.provider, a.enabled, a.credentialsEnc])).toEqual([
      ["SHIPSTATION", false, null],
      ["BRIDGE_SOURCE", false, null],
    ]);

    // Re-running leaves an account someone set up alone.
    await db.shippingProviderAccount.update({
      where: { provider: "SHIPSTATION" },
      data: { enabled: true },
    });
    await seedDemoOrders(db, { fakeShipping: true });
    expect(
      (await db.shippingProviderAccount.findUniqueOrThrow({ where: { provider: "SHIPSTATION" } }))
        .enabled,
    ).toBe(true);
  });

  it("with fake providers, rates every QA package from both, cheapest selected", async () => {
    await seedDemoOrders(db, { fakeShipping: true });

    const orders = await qaOrders();
    expect(orders.length).toBeGreaterThan(0);
    // The 3-box order's boxes 1 and 2 ship together on a group rate (next test).
    for (const order of orders.filter((o) => o.plansStatus === "NONE")) {
      const shipping = await getOrderShipping(db, qa, { orderId: order.id });
      for (const pkg of shipping.packages) {
        expect(pkg.ratesStatus, order.number).toBe("READY");
        expect(new Set(pkg.rates.map((r) => r.provider))).toEqual(
          new Set(["SHIPSTATION", "BRIDGE_SOURCE"]),
        );
        expect(pkg.rates.filter((r) => r.selected)).toEqual([pkg.rates[0]]);
        expect(pkg.rates.every((r) => !r.expired)).toBe(true);
      }
    }
  });

  it("with fake providers, quotes a 3-box QA order's groupings, the cheapest (1+2 · 3) selected", async () => {
    await seedDemoOrders(db, { fakeShipping: true });

    const [order, ...others] = (await qaOrders()).filter((o) => o.plansStatus !== "NONE");
    expect(others).toHaveLength(0);
    const sets = await db.rateSet.findMany({
      where: { orderId: order?.id },
      orderBy: { key: "asc" },
      include: { rates: true, packages: { include: { package: true } } },
    });
    // Every set of 2+ boxes is quoted; no carrier takes all three on one label (MAX-BOXES-2).
    expect(sets.map((s) => [s.key, s.ratesStatus, s.rates.length > 0])).toEqual([
      ["1", "READY", true],
      ["1+2", "READY", true],
      ["1+2+3", "FAILED", false],
      ["1+3", "READY", true],
      ["2", "READY", true],
      ["2+3", "READY", true],
      ["3", "READY", true],
    ]);
    expect(
      sets
        .find((s) => s.key === "1+2")
        ?.packages.map((p) => p.package.number)
        .sort(),
    ).toEqual([1, 2]);
    const selected = sets.flatMap((s) => s.rates.filter((r) => r.selected).map(() => s.key));
    expect(selected.sort()).toEqual(["1+2", "3"]);
    const cheapest = (key: string) =>
      Math.min(...(sets.find((s) => s.key === key)?.rates.map((r) => r.amountCents) ?? []));
    expect(cheapest("1+2")).toBeLessThan(cheapest("1") + cheapest("2"));

    // Seeding again adds nothing.
    const before = { sets: await db.rateSet.count(), rates: await db.shippingRate.count() };
    await seedDemoOrders(db, { fakeShipping: true });
    expect({ sets: await db.rateSet.count(), rates: await db.shippingRate.count() }).toEqual(
      before,
    );
  });

  it("with fake providers, shows one QA order's corrected address beside the original", async () => {
    await seedDemoOrders(db, { fakeShipping: true });

    const corrected = (await qaOrders()).filter((o) => o.shipToStatus === "CORRECTED");
    expect(corrected).toHaveLength(1);
    const shipping = await getOrderShipping(db, qa, { orderId: corrected[0]?.id as string });
    expect(shipping.shipTo.original?.address1).toMatch(/\bStreet\b/);
    expect(shipping.shipTo.address?.address1).toBe(
      shipping.shipTo.original?.address1?.replace(/\bStreet\b/, "St"),
    );
  });

  it("stores what the fakes answer, so a refresh changes nothing but timestamps", async () => {
    await seedDemoOrders(db, { fakeShipping: true });
    expect((await loadSettings(db)).shipFromAddress).not.toBeNull();

    for (const order of await qaOrders()) {
      const seeded = await fetched(order.id);
      // Resolve and check the address again too, as a fresh fetch does.
      const { rateGeneration } = await db.order.update({
        where: { id: order.id },
        data: { shipTo: Prisma.DbNull, rateGeneration: { increment: 1 } },
      });
      const providers = [
        createFakeShippingProvider("SHIPSTATION"),
        createFakeShippingProvider("BRIDGE_SOURCE"),
      ];
      await fetchRates(db, providers, { orderId: order.id, generation: rateGeneration });
      // The worker runs `rates.groups` next; the seed quotes groupings for one order only, and
      // leaves the others' boxes one label each (Wendy Bravo's refused second label).
      const grouped = seeded.plansStatus === "READY";
      if (grouped) {
        const groups = await fetchGroupRates(db, providers, {
          orderId: order.id,
          generation: rateGeneration,
        });
        expect(groups.status, order.number).toBe("done");
      }

      const after = await fetched(order.id);
      expect(grouped ? after : { ...after, plansStatus: seeded.plansStatus }, order.number).toEqual(
        seeded,
      );
    }
  });

  it("without fake providers, adds no provider catalogs or ship-to", async () => {
    await seedDemoOrders(db);

    expect(
      await db.shippingCarrier.count({
        where: { externalId: { in: ["se-demo-ground", "DEMOGND"] } },
      }),
    ).toBe(0);
    expect(await db.order.count({ where: { shipTo: { not: Prisma.DbNull } } })).toBe(0);
  });
});
