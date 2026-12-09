import { randomBytes } from "node:crypto";
import type { Db, Prisma } from "@woolrus/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { boxRates, createOrder, type PackageSpec } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import {
  createFakeShippingProvider,
  type FakeShipStationProvider,
} from "../adapters/shipping/fake";
import type {
  ProviderId,
  ProviderRate,
  RateRequest,
  ShippingProvider,
} from "../adapters/shipping/provider";
import { queues } from "../jobs";
import { loadSettings } from "../settings/service";
import { fetchGroupRates, GROUP_QUOTES_PER_PROVIDER, runRatesGroupsJob } from "./groups";
import { setProviderCredentials } from "./providers";
import { fetchRates } from "./rates";

// SPEC-shipment-plans "Quoting", phase 2: the `rates.groups` job (#343).

const db: Db = testDb();
afterAll(() => db.$disconnect());
afterEach(() => vi.unstubAllEnvs());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name IN (${queues.ratesFetch}, ${queues.ratesGroups})`;
  await loadSettings(db);
  await db.settings.updateMany({
    data: {
      shipFromAddress: {
        name: "Warehouse",
        phone: "512-555-0000",
        address1: "100 Dock Rd",
        city: "Austin",
        state: "TX",
        postalCode: "78702",
        country: "US",
      } as Prisma.InputJsonValue,
    },
  });
});

/** A fake provider's catalog as a sync stores it, with only `enabled` service codes on. */
async function catalog(provider: ProviderId, enabled: string[]) {
  for (const carrier of await createFakeShippingProvider(provider).listCarriers()) {
    await db.shippingCarrier.create({
      data: {
        provider,
        externalId: carrier.externalId,
        code: carrier.externalId,
        name: carrier.name,
        enabled: carrier.services.some((s) => enabled.includes(s.code)),
        services: {
          create: carrier.services.map((s) => ({
            code: s.code,
            name: s.name,
            domestic: s.domestic,
            international: s.international,
            enabled: enabled.includes(s.code),
            providerData: s.providerData as Prisma.InputJsonObject,
          })),
        },
      },
    });
  }
}

/** An order in QA with these boxes, its singles already fetched by `providers`. */
async function quotedOrder(boxes: PackageSpec[], providers: ShippingProvider[]) {
  const built = await createOrder(db, {
    status: "QA",
    lines: [{ quantity: boxes.length, pickStatus: "PICKED" }],
    packages: boxes.map((box) => ({ items: [{ line: 0, quantity: 1 }], ...box })),
  });
  await db.order.update({ where: { id: built.order.id }, data: { rateGeneration: 1 } });
  const payload = { orderId: built.order.id, generation: 1 };
  await fetchRates(db, providers, payload);
  return { ...built, payload };
}

const groupRequests = (provider: FakeShipStationProvider) =>
  provider.requests.filter((r) => r.operation === "getRates" && (r.parcelCount ?? 1) > 1);

const setsOf = (orderId: string) =>
  db.rateSet.findMany({
    where: { orderId },
    orderBy: { key: "asc" },
    include: { rates: { orderBy: { amountCents: "asc" } }, packages: true },
  });

const selectedKeys = async (orderId: string) =>
  (await setsOf(orderId)).filter((s) => s.rates.some((r) => r.selected)).map((s) => s.key);

const groupJobs = (orderId: string) =>
  db.$queryRaw<{ data: { orderId: string; generation: number } }[]>`
    SELECT data FROM pgboss.job WHERE name = ${queues.ratesGroups} AND data->>'orderId' = ${orderId}`;

/**
 * A ShipStation-shaped provider with one service, priced per request by `price` (cents, or null for
 * no rate). It records the most requests it had in flight at once.
 */
function priced(price: (request: RateRequest) => number | null, latencyMs = 0) {
  const base = createFakeShippingProvider("SHIPSTATION") as FakeShipStationProvider;
  const state = { inFlight: 0, maxInFlight: 0, groupCalls: 0 };
  const provider = Object.assign(base, {
    state,
    async getRates(request: RateRequest): Promise<ProviderRate[]> {
      if (request.packages.length > 1) state.groupCalls += 1;
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((r) => setTimeout(r, latencyMs));
      state.inFlight -= 1;
      const amountCents = price(request);
      if (amountCents === null) return [];
      return [
        {
          carrierExternalId: "se-demo-ground",
          serviceCode: "demo_ground",
          serviceName: "Demo Ground",
          providerRateId: `rate-${randomBytes(4).toString("hex")}`,
          amountCents,
          currency: "USD",
          deliveryDays: 3,
          guaranteed: false,
          trackable: true,
        },
      ];
    },
  });
  return provider;
}

describe("rates.groups quoting (SC 1)", () => {
  it("quotes the 4 groups of 3 different boxes once per provider, and writes each set", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const shipStation = createFakeShippingProvider("SHIPSTATION") as FakeShipStationProvider;
    const { order, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }, { weightOz: 30 }],
      [shipStation],
    );

    expect(await fetchGroupRates(db, [shipStation], payload)).toEqual({ status: "done" });

    expect(groupRequests(shipStation).map((r) => r.parcelCount)).toEqual(
      expect.arrayContaining([2, 2, 2, 3]),
    );
    expect(groupRequests(shipStation)).toHaveLength(4);
    const sets = await setsOf(order.id);
    expect(sets.map((s) => [s.key, s.ratesStatus, s.packages.length])).toEqual([
      ["1", "READY", 1],
      ["1+2", "READY", 2],
      ["1+2+3", "READY", 3],
      ["1+3", "READY", 2],
      ["2", "READY", 1],
      ["2+3", "READY", 2],
      ["3", "READY", 1],
    ]);
    for (const set of sets) expect(set.rates.length).toBeGreaterThan(0);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "READY",
    });
  });

  it("quotes 3 identical boxes as 2 groups and copies the answer to every alike set", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const shipStation = createFakeShippingProvider("SHIPSTATION") as FakeShipStationProvider;
    const { order, payload } = await quotedOrder(
      [{ weightOz: 16 }, { weightOz: 16 }, { weightOz: 16 }],
      [shipStation],
    );

    await fetchGroupRates(db, [shipStation], payload);

    expect(
      groupRequests(shipStation)
        .map((r) => r.parcelCount)
        .sort(),
    ).toEqual([2, 3]);
    const sets = await setsOf(order.id);
    const amount = (key: string) => sets.find((s) => s.key === key)?.rates[0]?.amountCents;
    expect(amount("1+2")).toBeDefined();
    expect(amount("1+3")).toBe(amount("1+2"));
    expect(amount("2+3")).toBe(amount("1+2"));
    expect(amount("1+2+3")).toBeDefined();
  });

  it(`never has more than ${GROUP_QUOTES_PER_PROVIDER} requests in flight per provider`, async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced((r) => 500 * r.packages.length, 20);
    const { payload } = await quotedOrder(
      [{ weightOz: 1 }, { weightOz: 2 }, { weightOz: 3 }, { weightOz: 4 }, { weightOz: 5 }],
      [provider],
    );
    provider.state.maxInFlight = 0;

    await fetchGroupRates(db, [provider], payload);

    // 2⁵ − 5 − 1 = 26 groups, all different.
    expect(provider.state.groupCalls).toBe(26);
    expect(provider.state.maxInFlight).toBe(GROUP_QUOTES_PER_PROVIDER);
  });

  it("logs each quoted group as one multi-parcel fetch", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const shipStation = createFakeShippingProvider("SHIPSTATION");
    const { order, packages, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }],
      [shipStation],
    );

    await fetchGroupRates(db, [shipStation], payload);

    const fetches = await db.rateFetch.findMany({
      where: { orderId: order.id, parcelCount: { gt: 1 } },
      include: { quotes: true },
    });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toMatchObject({
      packageId: null,
      rateSetKey: "1+2",
      parcelCount: 2,
      boxId: packages[0]?.boxId,
      parcels: [
        expect.objectContaining({ packageId: packages[0]?.id, weightOz: 10 }),
        expect.objectContaining({ packageId: packages[1]?.id, weightOz: 20 }),
      ],
    });
    const set = (await setsOf(order.id)).find((s) => s.key === "1+2");
    expect(set?.rates.map((r) => r.quoteId).sort()).toEqual(
      fetches[0]?.quotes.map((q) => q.id).sort(),
    );
    // Singles are logged as before.
    expect(await db.rateFetch.count({ where: { orderId: order.id, parcelCount: 1 } })).toBe(2);
  });

  it("leaves a set without the service that refuses several boxes, with no package error", async () => {
    await catalog("SHIPSTATION", ["demo_ground", "demo_express"]);
    const shipStation = createFakeShippingProvider("SHIPSTATION");
    const { order, packages, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }],
      [shipStation],
    );
    await db.order.update({
      where: { id: order.id },
      data: { shipTo: { ...(await shipToOf(order.id)), address2: "NO-MULTI-demo_ground" } },
    });

    await fetchGroupRates(db, [shipStation], payload);

    const group = (await setsOf(order.id)).find((s) => s.key === "1+2");
    expect(group?.rates.map((r) => r.serviceCode)).toEqual(["demo_express"]);
    for (const pkg of packages) {
      expect(await db.package.findUniqueOrThrow({ where: { id: pkg.id } })).toMatchObject({
        ratesStatus: "READY",
        rateErrors: [],
      });
    }
  });

  it("marks a set nobody would quote as failed, and keeps one label per box", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced((r) => (r.packages.length > 1 ? null : 900));
    const { order, payload } = await quotedOrder([{ weightOz: 10 }, { weightOz: 20 }], [provider]);

    await fetchGroupRates(db, [provider], payload);

    const sets = await setsOf(order.id);
    expect(sets.find((s) => s.key === "1+2")).toMatchObject({ ratesStatus: "FAILED", rates: [] });
    expect(await selectedKeys(order.id)).toEqual(["1", "2"]);
  });
});

async function shipToOf(orderId: string) {
  const { shipTo } = await db.order.findUniqueOrThrow({ where: { id: orderId } });
  return shipTo as Prisma.JsonObject;
}

describe("rates.fetch enqueues rates.groups (SC 14)", () => {
  it("enqueues one groups job for the same generation on a domestic 2+ box order", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const { order } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }],
      [createFakeShippingProvider("SHIPSTATION")],
    );

    expect((await groupJobs(order.id)).map((j) => j.data)).toEqual([
      { orderId: order.id, generation: 1, trigger: "PACKING_COMPLETE" },
    ]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "FETCHING",
    });
  });

  it("enqueues none for a 1-box order", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const { order } = await quotedOrder(
      [{ weightOz: 10 }],
      [createFakeShippingProvider("SHIPSTATION")],
    );

    expect(await groupJobs(order.id)).toEqual([]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "NONE",
    });
  });

  it("enqueues none for an international order", async () => {
    await catalog("SHIPSTATION", ["demo_express_intl"]);
    const mx = {
      name: "Luis",
      address1: "Av. Reforma 1",
      city: "CDMX",
      postalCode: "06600",
      country: "MX",
    };
    const built = await createOrder(db, {
      status: "QA",
      lines: [
        { quantity: 2, pickStatus: "PICKED", customs: { hsCode: "340111", countryOfOrigin: "US" } },
      ],
      packages: [{ items: [{ line: 0, quantity: 1 }] }, { items: [{ line: 0, quantity: 1 }] }],
    });
    await db.order.update({
      where: { id: built.order.id },
      data: { shippingAddress: mx, billingAddress: mx, rateGeneration: 1 },
    });

    await fetchRates(db, [createFakeShippingProvider("SHIPSTATION")], {
      orderId: built.order.id,
      generation: 1,
    });

    expect(await groupJobs(built.order.id)).toEqual([]);
  });
});

/** Singles 900 each; boxes 1 and 2 together 1200; any group with box 3 costs 5000. */
const oneTwoThenThree = (r: RateRequest) =>
  r.packages.length === 1 ? 900 : r.packages.some((p) => p.weightOz === 30) ? 5000 : 1200;

describe("choosing the plan (SC 2, 5)", () => {
  it("selects the cheapest plan, 1+2 · 3, when the groups are in", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced(oneTwoThenThree);
    const { order, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }, { weightOz: 30 }],
      [provider],
    );
    expect(await selectedKeys(order.id)).toEqual(["1", "2", "3"]);

    await fetchGroupRates(db, [provider], payload);

    expect(await selectedKeys(order.id)).toEqual(["1+2", "3"]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "READY",
      planChosenById: null,
    });
  });

  it("keeps a selection QA made earlier and only offers the new plans", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced(oneTwoThenThree);
    const { order, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }, { weightOz: 30 }],
      [provider],
    );
    const qa = await createActor(db, ["QA"]);
    await db.order.update({
      where: { id: order.id },
      data: { planChosenById: qa.userId, planChosenAt: new Date() },
    });

    await fetchGroupRates(db, [provider], payload);

    expect(await selectedKeys(order.id)).toEqual(["1", "2", "3"]);
    const group = (await setsOf(order.id)).find((s) => s.key === "1+2");
    expect(group?.rates.map((r) => r.amountCents)).toEqual([1200]);
  });
});

describe("a partly bought order (#345)", () => {
  it("re-rates and regroups only the boxes no live label covers, a label's second box included", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const singles: number[] = [];
    const provider = priced((r) => {
      if (r.packages.length === 1) singles.push(r.packages[0]?.weightOz ?? 0);
      return 900;
    });
    const { order, packages } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }, { weightOz: 30 }, { weightOz: 40 }],
      [provider],
    );
    const [one, two] = packages;
    // Shipment 1+2 was bought; 3+4's purchase failed, so its boxes have no live label.
    await createLinkedLabel(db, {
      orderId: order.id,
      packageIds: [one?.id as string, two?.id as string],
      status: "ACTIVE",
    });
    const kept = await db.shippingRate.findMany({ where: boxRates(two?.id as string) });
    await db.order.update({ where: { id: order.id }, data: { rateGeneration: 2 } });
    const payload = { orderId: order.id, generation: 2 };
    singles.length = 0;

    await fetchRates(db, [provider], payload);

    // Boxes 3 and 4 asked again, alone; box 2's rates untouched.
    expect(singles.toSorted()).toEqual([30, 40]);
    expect(await db.shippingRate.findMany({ where: boxRates(two?.id as string) })).toEqual(kept);
    expect((await groupJobs(order.id)).filter((j) => j.data.generation === 2)).toHaveLength(1);
    provider.state.groupCalls = 0;

    expect(await fetchGroupRates(db, [provider], payload)).toEqual({ status: "done" });

    expect(provider.state.groupCalls).toBe(1);
    expect((await setsOf(order.id)).filter((s) => s.key.includes("+")).map((s) => s.key)).toEqual([
      "3+4",
    ]);
  });
});

describe("staleness (SC 5)", () => {
  it("writes nothing when a newer rate generation was requested", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced(oneTwoThenThree);
    const { order, payload } = await quotedOrder([{ weightOz: 10 }, { weightOz: 20 }], [provider]);
    await db.order.update({ where: { id: order.id }, data: { rateGeneration: 2 } });

    expect(await fetchGroupRates(db, [provider], payload)).toEqual({ status: "stale" });

    expect((await setsOf(order.id)).map((s) => s.key)).toEqual(["1", "2"]);
    expect(provider.state.groupCalls).toBe(0);
  });

  it("writes nothing when a label was bought meanwhile", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const provider = priced(oneTwoThenThree);
    const { order, packages, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }, { weightOz: 30 }],
      [provider],
    );
    // The label is bought while the groups are being quoted.
    const getRates = provider.getRates.bind(provider);
    let bought = false;
    provider.getRates = async (request) => {
      if (!bought) {
        bought = true;
        await createLinkedLabel(db, {
          orderId: order.id,
          packageIds: [packages[0]?.id as string],
          status: "ACTIVE",
        });
      }
      return getRates(request);
    };

    expect(await fetchGroupRates(db, [provider], payload)).toEqual({ status: "stale" });

    expect((await setsOf(order.id)).map((s) => s.key)).toEqual(["1", "2", "3"]);
    expect(await selectedKeys(order.id)).toEqual(["1", "2", "3"]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "NONE",
    });
  });

  it("the job fails the plans on its last attempt when something throws", async () => {
    await catalog("SHIPSTATION", ["demo_ground"]);
    const { order, payload } = await quotedOrder(
      [{ weightOz: 10 }, { weightOz: 20 }],
      [createFakeShippingProvider("SHIPSTATION")],
    );
    // An enabled ShipStation whose stored credentials no longer decrypt (the key was rotated).
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
    const admin = await createActor(db, ["ADMIN"]);
    await setProviderCredentials(db, admin, {
      provider: "SHIPSTATION",
      credentials: { apiKey: "k" },
    });
    await db.shippingProviderAccount.update({
      where: { provider: "SHIPSTATION" },
      data: { enabled: true },
    });
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", randomBytes(32).toString("base64"));

    await expect(runRatesGroupsJob(db, payload, { finalAttempt: false })).rejects.toThrow();
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "FETCHING",
    });
    await expect(runRatesGroupsJob(db, payload, { finalAttempt: true })).rejects.toThrow();
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      plansStatus: "FAILED",
    });
  });
});
