import { expect, type Page } from "@playwright/test";
import {
  createFakeShippingProvider,
  createMemoryStorage,
  type ObjectStorage,
  purchaseLabels,
} from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { createOrder } from "./orders";
import { ensureShipFrom } from "./rates";

const db = createDb();

const shipTo = {
  name: "E2E Customer",
  address1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

/** The fake ShipStation's "Demo Ground" service, which is what its purchases accept. */
export async function demoService() {
  const existing = await db.shippingCarrier.findFirst({ where: { externalId: "se-demo-ground" } });
  const carrier =
    existing ??
    (await db.shippingCarrier.create({
      data: {
        provider: "SHIPSTATION",
        externalId: "se-demo-ground",
        code: "demo_ground",
        name: "Demo Ground",
        enabled: true,
      },
    }));
  const service =
    (await db.carrierService.findFirst({
      where: { carrierId: carrier.id, code: "demo_ground" },
    })) ??
    (await db.carrierService.create({
      data: {
        carrierId: carrier.id,
        code: "demo_ground",
        name: "Demo Ground",
        domestic: true,
        international: false,
        enabled: true,
      },
    }));
  return { carrier, service, created: !existing };
}

/**
 * A QA order claimed by `qaUserId`: one unit per package (so `packages` units of a product whose SKU
 * a scanner can read), each package with a $4.50 selected and a $6.00 alternative demo rate. Call
 * it inside `withSettingsLock`: it enables ShipStation, and `cleanup` puts that back.
 */
export async function qaJourneyOrder({
  qaUserId,
  packages = 1,
  address2,
  shippingChargedCents = 1000,
  existingOrderId,
}: {
  qaUserId: string;
  /** An order already in the database (e.g. imported from the dev store): it is moved to QA and kept on cleanup. */
  existingOrderId?: string;
  packages?: number;
  address2?: string;
  shippingChargedCents?: number;
}) {
  await ensureShipFrom();
  const before = await db.shippingProviderAccount.findUnique({
    where: { provider: "SHIPSTATION" },
  });
  await db.shippingProviderAccount.upsert({
    where: { provider: "SHIPSTATION" },
    create: { provider: "SHIPSTATION", enabled: true },
    update: { enabled: true },
  });
  const { carrier, service, created } = await demoService();

  const customerName = `E2E ${crypto.randomUUID()}`;
  const order = existingOrderId
    ? await db.order.findUniqueOrThrow({ where: { id: existingOrderId } })
    : await createOrder({ customerName, status: "QA", quantity: packages, ownProduct: true });
  await db.order.update({
    where: { id: order.id },
    data: {
      ...(existingOrderId ? { status: "QA" as const, statusChangedAt: new Date() } : {}),
      claimedById: qaUserId,
      claimedAt: new Date(),
      shippingChargedCents,
      shipTo: { ...shipTo, ...(address2 ? { address2 } : {}) },
    },
  });
  const line = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  const packageIds: string[] = [];
  for (let number = 1; number <= packages; number++) {
    const pkg = await db.package.create({
      data: { orderId: order.id, number, weightOz: 16, lengthIn: 8, widthIn: 6, heightIn: 4 },
    });
    packageIds.push(pkg.id);
    await db.packageItem.create({ data: { packageId: pkg.id, orderItemId: line.id, quantity: 1 } });
    await addDemoRates(pkg.id, { carrierId: carrier.id, serviceId: service.id });
  }

  return {
    order,
    customerName,
    sku: line.sku as string,
    packageIds,
    /**
     * Runs the `labels.purchase` job as the worker would (CI starts none), against the fake. Pass
     * `storage` to keep the PDFs where printing reads them.
     */
    runPurchase(requestedById: string, providerLabels = new Map(), storage?: ObjectStorage) {
      return runDemoPurchase(order.id, requestedById, providerLabels, storage);
    },
    async cleanup() {
      await db.shippingLabel.deleteMany({ where: { orderId: order.id } });
      await db.shippingRate.deleteMany({ where: { rateSet: { orderId: order.id } } });
      await db.order.update({ where: { id: order.id }, data: { claimedById: null } });
      if (created) {
        await db.carrierService.deleteMany({ where: { carrierId: carrier.id } });
        await db.shippingCarrier.deleteMany({ where: { id: carrier.id } });
      }
      await db.shippingProviderAccount.update({
        where: { provider: "SHIPSTATION" },
        data: { enabled: before?.enabled ?? false },
      });
    },
  };
}

/** The package's single-package rate set (SPEC-shipment-plans), made as a rate fetch makes it. */
export async function singleRateSetId(packageId: string): Promise<string> {
  const pkg = await db.package.findUniqueOrThrow({
    where: { id: packageId },
    select: { orderId: true, number: true, order: { select: { rateGeneration: true } } },
  });
  const set = await db.rateSet.upsert({
    where: { orderId_key: { orderId: pkg.orderId, key: String(pkg.number) } },
    create: {
      orderId: pkg.orderId,
      key: String(pkg.number),
      generation: pkg.order.rateGeneration,
      ratesStatus: "READY",
      fetchedAt: new Date(),
      packages: { create: { packageId } },
    },
    update: {},
    select: { id: true },
  });
  return set.id;
}

/** A $4.50 (selected) and a $6.00 Demo Ground rate on the package, as the fake ShipStation quotes. */
async function addDemoRates(
  packageId: string,
  { carrierId, serviceId }: { carrierId: string; serviceId: string },
) {
  const rateSetId = await singleRateSetId(packageId);
  for (const amountCents of [450, 600]) {
    await db.shippingRate.create({
      data: {
        rateSetId,
        provider: "SHIPSTATION",
        carrierId,
        serviceId,
        carrierCode: "demo_ground",
        serviceCode: "demo_ground",
        serviceName: "Demo Ground",
        providerRateId: `se-rate:se-demo-ground:demo_ground:${amountCents}`,
        amountCents,
        currency: "USD",
        selected: amountCents === 450,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  }
}

/** Runs the `labels.purchase` job for the order as the worker would (CI starts none), against the fake. */
export async function runDemoPurchase(
  orderId: string,
  requestedById: string,
  providerLabels = new Map(),
  storage: ObjectStorage = createMemoryStorage(),
) {
  const provider = createFakeShippingProvider("SHIPSTATION", { labels: providerLabels });
  await purchaseLabels(db, { providers: [provider], storage }, { orderId, requestedById });
}

/**
 * Rates the packages packing left on `orderId` as the `rates.fetch` job would with the fake
 * ShipStation (CI starts no worker): Demo Ground at $4.50 (selected) and $6.00, shipping to Austin.
 * Call it inside `withSettingsLock`: it enables ShipStation, and `cleanup` puts that back.
 */
export async function rateWithDemo(orderId: string) {
  await ensureShipFrom();
  const before = await db.shippingProviderAccount.findUnique({
    where: { provider: "SHIPSTATION" },
  });
  await db.shippingProviderAccount.upsert({
    where: { provider: "SHIPSTATION" },
    create: { provider: "SHIPSTATION", enabled: true },
    update: { enabled: true },
  });
  const { carrier, service, created } = await demoService();
  await db.order.update({ where: { id: orderId }, data: { shipTo } });
  const packages = await db.package.findMany({ where: { orderId, discardedAt: null } });
  for (const pkg of packages) {
    await addDemoRates(pkg.id, { carrierId: carrier.id, serviceId: service.id });
  }
  return {
    async cleanup() {
      await db.shippingLabel.deleteMany({ where: { orderId: orderId } });
      await db.shippingRate.deleteMany({ where: { rateSet: { orderId: orderId } } });
      if (created) {
        await db.carrierService.deleteMany({ where: { carrierId: carrier.id } });
        await db.shippingCarrier.deleteMany({ where: { id: carrier.id } });
      }
      await db.shippingProviderAccount.update({
        where: { provider: "SHIPSTATION" },
        data: { enabled: before?.enabled ?? false },
      });
    },
  };
}

/** The QA screen shows one package card at a time: picks package `number` by its tile. */
export async function showPackage(page: Page, number: number) {
  const tile = page.locator(`[data-testid="qa-package-tile"][data-package="${number}"]`);
  await tile.click();
  await expect(tile).toHaveAttribute("data-selected", "true");
}

/** Opens the shown package's shipping methods and picks the `index`th (cheapest first). */
export async function chooseRate(page: Page, index: number) {
  await page.getByTestId("qa-rate-chosen").click();
  await page.getByTestId("qa-rate").nth(index).click();
  // The dialog closes once the server has the choice.
  await expect(page.getByTestId("qa-rates")).toHaveCount(0);
}
