import type { RateError } from "@woolrus/contracts";
import { ShipFromAddress } from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import {
  type Parcel,
  PROVIDER_TIMEOUT_MS,
  type RateRequest,
  type ShippingProvider,
} from "../adapters/shipping/provider";
import { type AdapterFactories, createShippingProviders } from "../adapters/shipping/registry";
import type { JobPayloads, queues } from "../jobs";
import { type LoggedParcel, logRateFetch } from "../rate-history/log";
import { loadSettings } from "../settings/service";
import { customsOrderItemInclude } from "../shipping/customs";
import { notifyOrderChanged } from "../workflow/notify";
import { resolveShipTo } from "./address";
import { compareRates } from "./compare";
import { choosePlan, type PlanPackage, type PlanRateSet } from "./plans";
import { type LaneProvider, laneProviders, type ProviderOutcome, quoteParcel } from "./quote";
import { rateSetKey } from "./rate-sets";
import { isCurrent, parcel, quoteOnlyProviders, RATE_TTL_HOURS } from "./rates";

// Phase 2 of the rate fetch (SPEC-shipment-plans "Quoting", job `rates.groups`): once the singles
// are written, every set of 2+ unlabelled boxes of a domestic order is quoted as one shipment, the
// group rate sets are written, and the cheapest plan is selected unless QA already chose one.
// Alike sets (the same parcels as a multiset) are quoted once and the answer copied to each.

/** At most this many rate requests in flight per provider. */
export const GROUP_QUOTES_PER_PROVIDER = 4;
/** A provider that fails transiently (429, 5xx, timeout) is asked again this many times. */
const TRANSIENT_RETRIES = 2;
/** The first retry waits this long, doubling each time. */
const RETRY_DELAY_MS = 1_000;
/** Writing a large order's sets takes a while: 10 boxes is 1,013 sets. */
const WRITE_TIMEOUT_MS = 120_000;

type GroupsPayload = JobPayloads[typeof queues.ratesGroups];

export type FetchGroupRatesOptions = {
  now?: Date;
  timeoutMs?: number;
  retryDelayMs?: number;
};

export type FetchGroupRatesResult = { status: "done" | "stale" };

const orderInclude = {
  packages: {
    where: { discardedAt: null, labelLinks: { none: { live: true } } },
    orderBy: { number: "asc" },
    include: {
      box: true,
      items: { include: { orderItem: { include: customsOrderItemInclude } } },
    },
  },
} as const satisfies Prisma.OrderInclude;

type GroupPackage = Prisma.OrderGetPayload<{
  include: typeof orderInclude;
}>["packages"][number] & { parcel: Parcel };

/** Two boxes are alike when their rounded outer size and weight are. */
export function parcelShape({ lengthIn, widthIn, heightIn, weightOz }: Parcel): string {
  return `${[lengthIn, widthIn, heightIn].map((n) => n.toFixed(2)).join("x")}@${weightOz.toFixed(2)}`;
}

/** One quote: the boxes asked about, and every set of alike boxes that copies its answer. */
type Group = { members: GroupPackage[]; sets: GroupPackage[][] };

/** Every set of 2+ packages, alike sets grouped under the first (lowest-numbered) one. */
function enumerateGroups(packages: GroupPackage[]): Group[] {
  const groups = new Map<string, Group>();
  const shapes = packages.map((p) => parcelShape(p.parcel));
  for (let mask = 1; mask < 2 ** packages.length; mask++) {
    const indexes = packages.flatMap((_, i) => (mask & (2 ** i) ? [i] : []));
    if (indexes.length < 2) continue;
    const members = indexes.map((i) => packages[i] as GroupPackage);
    const signature = indexes
      .map((i) => shapes[i])
      .sort()
      .join("|");
    const group = groups.get(signature);
    if (group) group.sets.push(members);
    else groups.set(signature, { members, sets: [members] });
  }
  return [...groups.values()];
}

/** Runs at most `limit` of the calls at once, in the order they were made. */
function limiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(call: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await call();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One provider's answer for a group. A transient failure is asked again with backoff; a refusal or
 * no rate leaves the set without this provider's rates.
 */
async function askGroup(
  entry: LaneProvider,
  request: Omit<RateRequest, "services">,
  { timeoutMs, retryDelayMs }: { timeoutMs: number; retryDelayMs: number },
): Promise<ProviderOutcome> {
  for (let attempt = 0; ; attempt++) {
    const [outcome] = await quoteParcel([entry], request, { timeoutMs });
    const answer = outcome as ProviderOutcome;
    if (answer.ok || answer.permanent || attempt >= TRANSIENT_RETRIES) return answer;
    await sleep(retryDelayMs * 2 ** attempt);
  }
}

/**
 * One `rates.groups` run. Returns `stale` without writing when a newer fetch was requested, or a
 * label was bought for one of the boxes, while it quoted.
 */
export async function fetchGroupRates(
  db: Db,
  providers: ShippingProvider[],
  { orderId, generation, trigger = "PACKING_COMPLETE" }: GroupsPayload,
  {
    now = new Date(),
    timeoutMs = PROVIDER_TIMEOUT_MS,
    retryDelayMs = RETRY_DELAY_MS,
  }: FetchGroupRatesOptions = {},
): Promise<FetchGroupRatesResult> {
  const order = await db.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order || order.rateGeneration !== generation) return { status: "stale" };

  const stored =
    order.shipTo === null
      ? null
      : resolveShipTo({ shippingAddress: order.shipTo, billingAddress: null });
  const shipTo = stored?.kind === "complete" ? stored.address : null;
  const shipFrom = ShipFromAddress.safeParse((await loadSettings(db)).shipFromAddress);
  const packages = order.packages.flatMap((pkg) => {
    const size = parcel(pkg);
    return size ? [{ ...pkg, parcel: size }] : [];
  });
  if (
    !shipTo ||
    !shipFrom.success ||
    shipTo.country !== shipFrom.data.country ||
    packages.length < 2 ||
    providers.length === 0
  ) {
    return finish(db, orderId, generation, "NONE");
  }

  const lane = await laneProviders(db, providers, { domestic: true });
  const limits = new Map(
    lane.map((entry) => [entry.provider.id, limiter(GROUP_QUOTES_PER_PROVIDER)]),
  );
  const residential = order.shipToResidential ?? !shipTo.company;
  const base = { orderNumber: order.number, shipFrom: shipFrom.data, shipTo, residential };
  const groups = enumerateGroups(packages);
  const answered = await Promise.all(
    groups.map(async (group) => {
      const request = {
        ...base,
        packages: group.members.map((p) => p.parcel),
        items: group.members.flatMap((p) =>
          p.items.map((item) => ({
            sku: item.orderItem.sku,
            name: item.orderItem.name,
            quantity: item.quantity,
          })),
        ),
      };
      const outcomes = await Promise.all(
        lane.map((entry) =>
          (limits.get(entry.provider.id) as ReturnType<typeof limiter>)(() =>
            askGroup(entry, request, { timeoutMs, retryDelayMs }),
          ),
        ),
      );
      return { group, outcomes };
    }),
  );

  const expiry = new Date(now.getTime() + RATE_TTL_HOURS * 3_600_000);
  const canPurchase = new Map(providers.map((p) => [p.id, p.capabilities.purchase]));
  const fakeProviders = new Set(providers.filter((p) => p.fake).map((p) => p.id));
  const packageIds = packages.map((p) => p.id);

  return db.$transaction(
    async (tx) => {
      const status = await isCurrent(tx, orderId, generation);
      if (!status) return { status: "stale" } as const;
      // A label bought meanwhile: the plan selected then was bought, and these groups are moot.
      const labelled = await tx.shippingLabelPackage.count({
        where: { live: true, packageId: { in: packageIds } },
      });
      if (labelled > 0) {
        await tx.order.update({ where: { id: orderId }, data: { plansStatus: "NONE" } });
        await notifyOrderChanged(tx, { id: orderId, status });
        return { status: "stale" } as const;
      }

      // Earlier groups of these boxes are replaced; sets that are no longer asked about go stale.
      const earlier = await tx.rateSet.findMany({
        where: {
          orderId,
          key: { contains: "+" },
          packages: { every: { packageId: { in: packageIds } } },
        },
        select: { id: true },
      });
      await tx.shippingRate.deleteMany({
        where: { rateSetId: { in: earlier.map((s) => s.id) } },
      });
      await tx.rateSet.updateMany({
        where: { id: { in: earlier.map((s) => s.id) } },
        data: { ratesStatus: "STALE" },
      });

      for (const { group, outcomes } of answered) {
        await writeGroup(tx, {
          orderId,
          generation,
          trigger,
          group,
          outcomes,
          shipTo,
          residential,
          now,
          expiry,
          canPurchase,
          fakeProviders,
        });
      }

      const current = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { planChosenById: true },
      });
      if (current.planChosenById === null) await selectCheapestPlan(tx, orderId, generation, now);
      await tx.order.update({ where: { id: orderId }, data: { plansStatus: "READY" } });
      await notifyOrderChanged(tx, { id: orderId, status });
      return { status: "done" } as const;
    },
    { timeout: WRITE_TIMEOUT_MS },
  );
}

type WriteGroupInput = {
  orderId: string;
  generation: number;
  trigger: NonNullable<GroupsPayload["trigger"]>;
  group: Group;
  outcomes: ProviderOutcome[];
  shipTo: NonNullable<Parameters<typeof logRateFetch>[1]["shipTo"]>;
  residential: boolean;
  now: Date;
  expiry: Date;
  canPurchase: Map<string, boolean>;
  fakeProviders: Set<ShippingProvider["id"]>;
};

/** Logs the group's fetch once and writes its rates to every alike set. */
async function writeGroup(tx: DbTx, input: WriteGroupInput) {
  const { group, outcomes, canPurchase } = input;
  const rates = outcomes.flatMap((o) => (o.ok ? o.rates : [])).sort(compareRates);
  const errors: RateError[] = outcomes.flatMap((o) =>
    o.ok
      ? []
      : [{ provider: o.provider, messageKey: o.messageKey, ...(o.params && { params: o.params }) }],
  );
  const parcels: LoggedParcel[] = group.members.map((p) => ({
    packageId: p.id,
    boxId: p.boxId,
    ...p.parcel,
  }));
  const logged = await logRateFetch(tx, {
    source: "ORDER",
    trigger: input.trigger,
    orderId: input.orderId,
    rateSetKey: rateSetKey(group.members.map((p) => p.number)),
    shipTo: input.shipTo,
    residential: input.residential,
    international: false,
    boxId: group.members[0]?.boxId ?? null,
    parcel: group.members[0]?.parcel as Parcel,
    parcels,
    providerErrors: errors,
    rates: rates.map((rate) => ({
      ...rate,
      carrierId: rate.service.carrierId,
      serviceId: rate.service.id,
      carrierCode: rate.service.carrier.code,
      quoteOnly: canPurchase.get(rate.provider) !== true,
    })),
    fakeProviders: input.fakeProviders,
  });

  for (const members of group.sets) {
    const memberIds = members.map((p) => p.id);
    const key = rateSetKey(members.map((p) => p.number));
    const state = {
      generation: input.generation,
      ratesStatus: rates.length > 0 ? ("READY" as const) : ("FAILED" as const),
      rateErrors: errors as Prisma.InputJsonArray,
      fetchedAt: input.now,
    };
    const set = await tx.rateSet.upsert({
      where: { orderId_key: { orderId: input.orderId, key } },
      create: { orderId: input.orderId, key, ...state },
      update: state,
      select: { id: true },
    });
    await tx.rateSetPackage.deleteMany({
      where: { rateSetId: set.id, packageId: { notIn: memberIds } },
    });
    await tx.rateSetPackage.createMany({
      data: memberIds.map((packageId) => ({ rateSetId: set.id, packageId })),
      skipDuplicates: true,
    });
    await tx.shippingRate.createMany({
      data: rates.map((rate, i) => ({
        quoteId: logged.quoteIds[i] ?? null,
        // Old form until the contract migration: a group rate's package is its first box.
        packageId: memberIds[0] as string,
        rateSetId: set.id,
        provider: rate.provider,
        carrierId: rate.service.carrierId,
        serviceId: rate.service.id,
        providerRateId: rate.providerRateId ?? null,
        providerShipmentId: rate.providerShipmentId ?? null,
        carrierCode: rate.service.carrier.code,
        serviceCode: rate.serviceCode,
        serviceName: rate.serviceName,
        amountCents: rate.amountCents,
        currency: rate.currency,
        deliveryDays: rate.deliveryDays ?? null,
        estimatedDeliveryAt: rate.estimatedDeliveryAt ?? null,
        guaranteed: rate.guaranteed,
        trackable: rate.trackable,
        selected: false,
        fetchedAt: input.now,
        expiresAt: rate.expiresAt ?? input.expiry,
      })),
    });
  }
}

/**
 * Selects the cheapest plan over this generation's sets of the unlabelled packages: each of its
 * sets on its cheapest purchasable rate, every other rate of those sets unselected.
 */
async function selectCheapestPlan(tx: DbTx, orderId: string, generation: number, now: Date) {
  const packages = await tx.package.findMany({
    where: { orderId, discardedAt: null, labelLinks: { none: { live: true } } },
    orderBy: { number: "asc" },
    include: { box: true },
  });
  const ids = packages.map((p) => p.id);
  const sets = await tx.rateSet.findMany({
    where: { orderId, generation, packages: { every: { packageId: { in: ids } } } },
    include: {
      packages: { select: { packageId: true } },
      rates: { where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
    },
  });
  const planPackages: PlanPackage[] = packages.map((p) => {
    const size = parcel(p);
    return { id: p.id, number: p.number, ...(size && { shape: parcelShape(size) }) };
  });
  const planSets: PlanRateSet<(typeof sets)[number]["rates"][number]>[] = sets.map((s) => ({
    id: s.id,
    key: s.key,
    packageIds: s.packages.map((m) => m.packageId),
    rates: s.rates,
  }));
  const { cheapest } = choosePlan(planPackages, planSets, await quoteOnlyProviders(tx));
  if (!cheapest) return;
  // Unselect first: one selected rate per set, and (until the contract migration) per package.
  await tx.shippingRate.updateMany({
    where: { rateSetId: { in: sets.map((s) => s.id) }, selected: true },
    data: { selected: false, selectionReason: null, selectionNote: null },
  });
  await tx.shippingRate.updateMany({
    where: { id: { in: cheapest.shipments.map((s) => s.rate.id) } },
    data: { selected: true },
  });
}

/** Ends the job without quoting, when the generation is still current. */
async function finish(
  db: Db,
  orderId: string,
  generation: number,
  plansStatus: "NONE" | "FAILED",
): Promise<FetchGroupRatesResult> {
  return db.$transaction(async (tx) => {
    const status = await isCurrent(tx, orderId, generation);
    if (!status) return { status: "stale" } as const;
    await tx.order.update({ where: { id: orderId }, data: { plansStatus } });
    await notifyOrderChanged(tx, { id: orderId, status });
    return { status: "done" } as const;
  });
}

export type RatesGroupsJobOptions = { finalAttempt?: boolean; adapters?: AdapterFactories };

/**
 * The worker's handler: the enabled providers, then `fetchGroupRates`. An error on the last attempt
 * fails the plans before it's rethrown, so QA stops showing "Looking for cheaper groupings…". One
 * per box stays selected and buyable.
 */
export async function runRatesGroupsJob(
  db: Db,
  payload: GroupsPayload,
  { finalAttempt = true, adapters }: RatesGroupsJobOptions = {},
): Promise<FetchGroupRatesResult> {
  try {
    const providers = await createShippingProviders(db, adapters);
    return await fetchGroupRates(db, providers, payload);
  } catch (error) {
    if (finalAttempt) await finish(db, payload.orderId, payload.generation, "FAILED");
    throw error;
  }
}
