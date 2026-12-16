import {
  OrderAddress,
  type OrderShipping,
  type OrderShippingInput,
  type RateError,
  type RefreshRatesInput,
  ShipFromAddress,
} from "@woolrus/contracts";
import { type Db, type DbTx, Prisma, type RatesStatus, type WorkflowStatus } from "@woolrus/db";
import { z } from "zod";
import {
  type Parcel,
  PROVIDER_TIMEOUT_MS,
  type ProviderId,
  providerCanPurchase,
  providerIds,
  type ShipAddress,
  type ShippingProvider,
} from "../adapters/shipping/provider";
import { type AdapterFactories, createShippingProviders } from "../adapters/shipping/registry";
import { recordAudit } from "../audit";
import { refreshAddressKey } from "../combine/address-key";
import { enqueue } from "../enqueue";
import { AppError, notFound } from "../errors";
import { type JobPayloads, type OrderRateFetchTrigger, queues } from "../jobs";
import { packageMeasuresSelect, toPackageMeasures } from "../packing/measures";
import { type Actor, assertCan } from "../permissions";
import { logRateFetch } from "../rate-history/log";
import { loadSettings } from "../settings/service";
import { buildCustoms, customsLines, customsOrderItemInclude } from "../shipping/customs";
import { toNumber } from "../units";
import { isFreight, orderFlow } from "../workflow/flow";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { resolveShipTo } from "./address";
import { compareRates } from "./compare";
import {
  rateViewInclude,
  type ShipmentGroup,
  type ShipmentPackage,
  shipmentLabelSelect,
  storedErrors,
  toRateViews,
  toShipments,
} from "./order-shipments";
import { checkAddress, laneProviders, type ProviderOutcome, quoteParcel } from "./quote";
import { rateSetKey, upsertSingleRateSet } from "./rate-sets";

// The rate fetch (SPEC-carriers "Rate fetch", job `rates.fetch`): every enabled provider is asked
// for every package in parallel, and the merged rates are stored with the cheapest selected. Each
// enqueue bumps `Order.rateGeneration`, and every write checks it, so a refresh or a package change
// is never overwritten by an older job.

/** How long a rate is good for when the provider gives no expiry (decision 6). */
export const RATE_TTL_HOURS = 24;

/** Every provider failed in a way that may work later: pg-boss retries the job. */
export class RatesRetryError extends Error {
  constructor() {
    super("every shipping provider failed transiently");
    this.name = "RatesRetryError";
  }
}

type RatesPayload = JobPayloads[typeof queues.ratesFetch];

/**
 * Starts a fetch for the order's next generation on the caller's transaction, so it's enqueued
 * only if that commits. The caller holds the order's row lock. A freight-zone order is never
 * quoted (SPEC-zones): it gets no fetch and keeps its generation.
 */
export async function requestRateFetch(
  tx: DbTx,
  orderId: string,
  trigger: OrderRateFetchTrigger = "PACKING_COMPLETE",
): Promise<number> {
  if (isFreight(await orderFlow(tx, orderId))) {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { rateGeneration: true },
    });
    return order.rateGeneration;
  }
  const { rateGeneration } = await tx.order.update({
    where: { id: orderId },
    data: { rateGeneration: { increment: 1 } },
    select: { rateGeneration: true },
  });
  await enqueue(tx, queues.ratesFetch, { orderId, generation: rateGeneration, trigger });
  return rateGeneration;
}

/** Locks the order and returns its status while `generation` is still its current one, else null. */
export async function isCurrent(
  tx: DbTx,
  orderId: string,
  generation: number,
): Promise<WorkflowStatus | null> {
  const [row] = await tx.$queryRaw<{ generation: number; status: WorkflowStatus }[]>`
    SELECT rate_generation AS generation, status::text AS status FROM orders
    WHERE id = ${orderId}::uuid FOR UPDATE`;
  return row?.generation === generation ? row.status : null;
}

export type FetchRatesOptions = {
  now?: Date;
  /** False while pg-boss has retries left: a fetch where every provider failed transiently throws. */
  finalAttempt?: boolean;
  timeoutMs?: number;
};

export type FetchRatesResult = { status: "done" | "stale" };

const orderInclude = {
  packages: {
    where: { discardedAt: null },
    orderBy: { number: "asc" },
    include: {
      box: true,
      items: { include: { orderItem: { include: customsOrderItemInclude } } },
      // Live labels through their links, so a box on another box's label counts.
      labelLinks: { where: { live: true }, select: { labelId: true } },
    },
  },
} as const satisfies Prisma.OrderInclude;

const hasLiveLabel = async (tx: DbTx, packageId: string) =>
  (await tx.shippingLabelPackage.count({ where: { packageId, live: true } })) > 0;

type FetchOrder = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type FetchPackage = FetchOrder["packages"][number];

/** The package's outer size and weight, or null when it can't be rated yet. */
export function parcel(
  pkg: Pick<FetchPackage, "lengthIn" | "widthIn" | "heightIn" | "weightOz" | "box">,
): Parcel | null {
  const dims = (
    own: Prisma.Decimal | null,
    outer?: Prisma.Decimal | null,
    inner?: Prisma.Decimal,
  ) => toNumber(own ?? outer ?? inner ?? null);
  const lengthIn = dims(pkg.lengthIn, pkg.box?.outerLengthIn, pkg.box?.lengthIn);
  const widthIn = dims(pkg.widthIn, pkg.box?.outerWidthIn, pkg.box?.widthIn);
  const heightIn = dims(pkg.heightIn, pkg.box?.outerHeightIn, pkg.box?.heightIn);
  const weightOz = toNumber(pkg.weightOz);
  if (lengthIn === null || widthIn === null || heightIn === null || weightOz === null) return null;
  return { lengthIn, widthIn, heightIn, weightOz };
}

/**
 * Packages whose rates are ours to change: not discarded, and without a label that exists or may
 * exist at the carrier.
 */
const withoutLiveLabel = {
  discardedAt: null,
  labelLinks: { none: { live: true } },
} as const satisfies Prisma.PackageWhereInput;

/** The rates of every rate set holding one of the order's open boxes without a live label. */
const unlabelledRates = (orderId: string) =>
  ({
    rateSet: { orderId, packages: { some: { package: withoutLiveLabel } } },
  }) satisfies Prisma.ShippingRateWhereInput;

/**
 * Sets every package of the order without a live label to `status`, with these errors when it's a
 * failure.
 */
async function markPackages(
  tx: DbTx,
  orderId: string,
  status: RatesStatus,
  errors: RateError[] | undefined,
  now: Date,
) {
  await tx.package.updateMany({
    where: { orderId, ...withoutLiveLabel },
    data: {
      ratesStatus: status,
      ...(errors ? { rateErrors: errors, ratesFetchedAt: now } : {}),
    },
  });
}

/**
 * One `rates.fetch` run. Providers are passed in (the job builds the enabled ones), so tests use
 * fakes. Returns `stale` without writing when a newer fetch was requested meanwhile.
 */
export async function fetchRates(
  db: Db,
  providers: ShippingProvider[],
  { orderId, generation, trigger = "PACKING_COMPLETE" }: RatesPayload,
  {
    now = new Date(),
    finalAttempt = true,
    timeoutMs = PROVIDER_TIMEOUT_MS,
  }: FetchRatesOptions = {},
): Promise<FetchRatesResult> {
  const stale = { status: "stale" } as const;
  const done = { status: "done" } as const;
  const order = await db.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order || order.rateGeneration !== generation) return stale;

  // A ship-to already stored (and, from `carriers` validation, maybe corrected) is reused; the
  // address actions and a store address change clear it to resolve again.
  const stored =
    order.shipTo === null
      ? null
      : resolveShipTo({ shippingAddress: order.shipTo, billingAddress: null });
  const resolved = stored?.kind === "complete" ? null : resolveShipTo(order);
  const checked =
    resolved?.kind === "complete"
      ? await checkAddress(providers, resolved.address, { now, timeoutMs })
      : null;
  const shipTo = stored?.kind === "complete" ? stored.address : (checked?.shipTo ?? null);
  const shipFrom = ShipFromAddress.safeParse((await loadSettings(db)).shipFromAddress);

  const started = await db.$transaction(async (tx) => {
    const status = await isCurrent(tx, orderId, generation);
    if (!status) return "stale";
    if (resolved) {
      await tx.order.update({
        where: { id: orderId },
        data:
          resolved.kind === "complete" && checked
            ? {
                shipTo: toJson(checked.shipTo),
                shipToOriginal: toJson(resolved.address),
                shipToStatus: checked.status,
                shipToMessages: checked.messages,
                shipToCheckedAt: checked.checkedAt,
                shipToResidential: checked.residential ?? null,
              }
            : {
                shipTo: Prisma.DbNull,
                shipToOriginal: Prisma.DbNull,
                shipToStatus: "INCOMPLETE",
                shipToMessages: resolved.kind === "incomplete" ? resolved.missing : [],
                shipToCheckedAt: null,
                shipToResidential: null,
              },
      });
      await refreshAddressKey(tx, orderId);
    }
    // Nothing a provider could answer: fail every package now, saying why (an incomplete ship-to
    // says so on the order instead).
    const failure: RateError[] | null = !shipTo
      ? []
      : !shipFrom.success
        ? [{ provider: null, messageKey: "errors.carriers.noShipFrom" }]
        : providers.length === 0
          ? [{ provider: null, messageKey: "errors.carriers.noProviders" }]
          : null;
    // A failed fetch replaces earlier rates with none, as a successful one replaces them.
    if (failure) {
      await tx.shippingRate.deleteMany({ where: unlabelledRates(orderId) });
    }
    await markPackages(tx, orderId, failure ? "FAILED" : "FETCHING", failure ?? undefined, now);
    // The singles select one rate per box again, so nobody has chosen a plan in this generation.
    await tx.order.update({
      where: { id: orderId },
      data: {
        plansStatus: "NONE",
        planChosenById: null,
        planChosenAt: null,
        planSelectionReason: null,
        planSelectionNote: null,
      },
    });
    await notifyOrderChanged(tx, { id: orderId, status });
    return failure ? "failed" : "fetching";
  });
  if (started === "stale") return stale;
  if (started === "failed" || !shipTo || !shipFrom.success) return done;

  const domestic = shipTo.country === shipFrom.data.country;
  const lane = await laneProviders(db, providers, { domestic });
  const base = {
    orderNumber: order.number,
    shipFrom: shipFrom.data,
    shipTo,
    // Assumption 7 unless the address check says, now or when the stored ship-to was checked.
    residential: checked?.residential ?? order.shipToResidential ?? !shipTo.company,
  };

  const asked = await Promise.all(
    order.packages
      .filter((pkg) => pkg.labelLinks.length === 0)
      .map(async (pkg) => {
        const size = parcel(pkg);
        // `quoted` is the parcel the providers were asked about. Without one (no parcel yet, or
        // customs data missing) nothing is logged: that's our data, not a provider failing.
        if (!size) {
          const outcome: ProviderOutcome = {
            provider: null,
            ok: false,
            messageKey: "errors.carriers.packageIncomplete",
            permanent: true,
          };
          return { pkg, quoted: null, outcomes: [outcome] };
        }
        const declaration = domestic ? null : buildCustoms(customsLines(pkg.items));
        if (declaration && !declaration.complete) {
          const outcome: ProviderOutcome = {
            provider: null,
            ok: false,
            messageKey: "errors.shipping.customsIncomplete",
            permanent: true,
            params: { products: declaration.missing.join(", ") },
          };
          return { pkg, quoted: null, outcomes: [outcome] };
        }
        const outcomes = await quoteParcel(
          lane,
          {
            ...base,
            packages: [size],
            ...(declaration && { customs: declaration.customs }),
            items: pkg.items.map((item) => ({
              sku: item.orderItem.sku,
              name: item.orderItem.name,
              quantity: item.quantity,
            })),
          },
          { timeoutMs },
        );
        return { pkg, quoted: size, outcomes };
      }),
  );

  const outcomes = asked.flatMap((a) => a.outcomes);
  const transient = outcomes.some((o) => !o.ok && !o.permanent);
  if (!finalAttempt && transient && !outcomes.some((o) => o.ok)) throw new RatesRetryError();

  const expiry = new Date(now.getTime() + RATE_TTL_HOURS * 3_600_000);
  const canPurchase = new Map(providers.map((p) => [p.id, p.capabilities.purchase]));
  const fakeProviders = new Set(providers.filter((p) => p.fake).map((p) => p.id));
  for (const { pkg, quoted, outcomes } of asked) {
    const rates = outcomes.flatMap((o) => (o.ok ? o.rates : [])).sort(compareRates);
    // Cheapest first, so the first rate a provider can buy is the one to select; quote-only rates
    // are kept for comparison and never selected.
    const selectedIndex = rates.findIndex((rate) => canPurchase.get(rate.provider) === true);
    const errors: RateError[] = outcomes.flatMap((o) =>
      o.ok
        ? []
        : [
            {
              provider: o.provider,
              messageKey: o.messageKey,
              ...(o.params && { params: o.params }),
            },
          ],
    );
    const written = await db.$transaction(async (tx) => {
      const status = await isCurrent(tx, orderId, generation);
      if (!status) return false;
      // A label bought since the fetch began keeps the rate it was bought with.
      if (await hasLiveLabel(tx, pkg.id)) return true;
      // The log is written with the rates it describes, so QA's screen and the history agree.
      const logged = quoted
        ? await logRateFetch(tx, {
            source: "ORDER",
            trigger,
            orderId,
            packageId: pkg.id,
            shipTo,
            residential: base.residential,
            international: !domestic,
            boxId: pkg.boxId,
            parcel: quoted,
            providerErrors: errors,
            rates: rates.map((rate) => ({
              ...rate,
              carrierId: rate.service.carrierId,
              serviceId: rate.service.id,
              carrierCode: rate.service.carrier.code,
              quoteOnly: canPurchase.get(rate.provider) !== true,
            })),
            fakeProviders,
          })
        : null;
      const ratesStatus = rates.length > 0 ? "READY" : "FAILED";
      const rateSetId = await upsertSingleRateSet(tx, {
        orderId,
        packageId: pkg.id,
        packageNumber: pkg.number,
        generation,
        ratesStatus,
        rateErrors: errors,
        fetchedAt: now,
      });
      // The box's rates in every set holding it: its single set's are replaced below, and its
      // groupings are quoted again after the singles (`rates.groups`).
      await tx.shippingRate.deleteMany({
        where: { rateSet: { packages: { some: { packageId: pkg.id } } } },
      });
      await tx.shippingRate.createMany({
        data: rates.map((rate, i) => ({
          quoteId: logged?.quoteIds[i] ?? null,
          rateSetId,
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
          selected: i === selectedIndex,
          fetchedAt: now,
          expiresAt: rate.expiresAt ?? expiry,
        })),
      });
      await tx.package.update({
        where: { id: pkg.id },
        data: {
          ratesStatus,
          ratesFetchedAt: now,
          rateErrors: errors,
        },
      });
      await notifyOrderChanged(tx, { id: orderId, status });
      return true;
    });
    if (!written) return stale;
  }
  // Phase 2 (SPEC-shipment-plans "Quoting"): groupings of the boxes that could be quoted, on
  // domestic orders only.
  const groupable = asked.filter((a) => a.quoted).length;
  if (!domestic || groupable < 2) return done;
  const queued = await db.$transaction(async (tx) => {
    const status = await isCurrent(tx, orderId, generation);
    if (!status) return false;
    await tx.order.update({ where: { id: orderId }, data: { plansStatus: "FETCHING" } });
    await enqueue(tx, queues.ratesGroups, { orderId, generation, trigger });
    await notifyOrderChanged(tx, { id: orderId, status });
    return true;
  });
  return queued ? done : stale;
}

const toJson = (address: ShipAddress) => address as Prisma.InputJsonObject;

export type RatesJobOptions = { finalAttempt?: boolean; adapters?: AdapterFactories };

/**
 * The worker's handler: the enabled providers, then `fetchRates`. An error on the last attempt
 * (credentials that no longer decrypt, a database failure) fails the packages before it's rethrown,
 * so QA sees why instead of a fetch that never ends.
 */
export async function runRatesFetchJob(
  db: Db,
  payload: RatesPayload,
  { finalAttempt = true, adapters }: RatesJobOptions = {},
): Promise<FetchRatesResult> {
  try {
    const providers = await createShippingProviders(db, adapters);
    return await fetchRates(db, providers, payload, { finalAttempt });
  } catch (error) {
    if (finalAttempt && !(error instanceof RatesRetryError)) await failFetch(db, payload);
    throw error;
  }
}

async function failFetch(db: Db, { orderId, generation }: RatesPayload) {
  const now = new Date();
  await db.$transaction(async (tx) => {
    const status = await isCurrent(tx, orderId, generation);
    if (!status) return;
    await tx.shippingRate.deleteMany({ where: unlabelledRates(orderId) });
    await markPackages(
      tx,
      orderId,
      "FAILED",
      [{ provider: null, messageKey: "errors.internal" }],
      now,
    );
    await notifyOrderChanged(tx, { id: orderId, status });
  });
}

/** Locks an order in QA. */
async function lockInQa(tx: DbTx, orderId: string) {
  const order = await lockOrder(tx, orderId);
  if (order.status !== "QA") throw new AppError("CONFLICT", "errors.carriers.notInQa");
  return order;
}

/**
 * Locks an order whose address QA may change: in QA, with no live label (bought labels carry the
 * old address).
 */
export async function lockRerate(tx: DbTx, orderId: string) {
  const order = await lockInQa(tx, orderId);
  const live = await tx.shippingLabelPackage.count({
    where: { live: true, package: { orderId } },
  });
  if (live > 0) throw new AppError("CONFLICT", "errors.qa.addressLockedByLabel");
  return order;
}

/**
 * A new generation with every package fetching. `dropRates` when the ship-to changed: rates for
 * the old address can't be bought. Packages with a live label are left alone.
 */
export async function refetch(
  tx: DbTx,
  orderId: string,
  trigger: OrderRateFetchTrigger,
  { dropRates = false }: { dropRates?: boolean } = {},
): Promise<number> {
  const generation = await requestRateFetch(tx, orderId, trigger);
  // Freight orders have no rates to drop or fetch: nothing is marked fetching.
  if (isFreight(await orderFlow(tx, orderId))) return generation;
  if (dropRates) await tx.shippingRate.deleteMany({ where: { rateSet: { orderId } } });
  await tx.package.updateMany({
    where: { orderId, ...withoutLiveLabel },
    data: { ratesStatus: "FETCHING" },
  });
  return generation;
}

/**
 * QA asks again: a new generation, every package without a live label fetching until the job
 * answers. A partly bought order can re-rate the failed package; refused while a label is being
 * bought, or when every package has one. Audited.
 */
export async function refreshRates(
  db: Db,
  actor: Actor,
  { orderId }: RefreshRatesInput,
): Promise<OrderShipping> {
  assertCan(actor, "order.qa");
  await db.$transaction(async (tx) => {
    const order = await lockInQa(tx, orderId);
    if (isFreight(await orderFlow(tx, orderId))) {
      throw new AppError("CONFLICT", "errors.carriers.freightNoRates");
    }
    const links = await tx.shippingLabelPackage.findMany({
      where: { live: true, package: { orderId } },
      select: { packageId: true, label: { select: { status: true } } },
    });
    if (links.some((l) => l.label.status === "PURCHASING")) {
      throw new AppError("CONFLICT", "errors.qa.purchaseInProgress");
    }
    const packages = await tx.package.count({ where: { orderId, discardedAt: null } });
    if (packages > 0 && new Set(links.map((l) => l.packageId)).size === packages) {
      throw new AppError("CONFLICT", "errors.qa.allPackagesLabelled");
    }
    const generation = await refetch(tx, orderId, "REFRESH");
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: orderId,
      action: "rates.refresh",
      orderId,
      after: { generation },
    });
    await notifyOrderChanged(tx, { id: orderId, status: order.status });
  });
  return getOrderShipping(db, actor, { orderId });
}

const storedAddress = (value: Prisma.JsonValue | null) => {
  const parsed = OrderAddress.safeParse(value);
  return value !== null && parsed.success ? parsed.data : null;
};
const storedMessages = z.array(z.string()).catch([]);

/**
 * The order's ship-to, per package its own rates cheapest first (SPEC-carriers "Reads"), and how the
 * boxes ship together (issue #357).
 */
export async function getOrderShipping(
  db: Db,
  actor: Actor,
  { orderId }: OrderShippingInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<OrderShipping> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      shipTo: true,
      shipToOriginal: true,
      shipToStatus: true,
      shipToMessages: true,
      shipToCheckedAt: true,
      packages: {
        where: { discardedAt: null },
        orderBy: { number: "asc" },
        select: {
          id: true,
          number: true,
          ...packageMeasuresSelect,
          ratesStatus: true,
          ratesFetchedAt: true,
          rateErrors: true,
          // The box's own rates: those of its single-package set.
          rateSets: {
            where: { rateSet: { key: { not: { contains: "+" } } } },
            select: {
              rateSet: {
                select: {
                  rates: {
                    include: rateViewInclude,
                  },
                },
              },
            },
          },
          labelLinks: {
            where: { live: true },
            select: { label: { select: shipmentLabelSelect } },
          },
        },
      },
    },
  });
  if (!order) throw notFound();
  const packages = order.packages.map((p) => ({
    ...p,
    rates: p.rateSets.flatMap((member) => member.rateSet.rates),
    label: p.labelLinks[0]?.label ?? null,
  }));
  const [quoteOnly, groups] = await Promise.all([
    quoteOnlyProviders(db),
    shipmentGroups(db, packages),
  ]);
  return {
    orderId: order.id,
    refreshable: order.status === "QA" && order.packages.every((p) => p.labelLinks.length === 0),
    shipTo: {
      status: order.shipToStatus,
      address: storedAddress(order.shipTo),
      original: storedAddress(order.shipToOriginal),
      messages: storedMessages.parse(order.shipToMessages),
      checkedAt: order.shipToCheckedAt,
    },
    packages: packages.map((pkg) => {
      const { rates } = pkg;
      const selected = rates.find((rate) => rate.selected);
      return {
        id: pkg.id,
        number: pkg.number,
        ...toPackageMeasures(pkg),
        ratesStatus: pkg.ratesStatus,
        ratesFetchedAt: pkg.ratesFetchedAt,
        rateErrors: storedErrors.parse(pkg.rateErrors),
        selectionReason: selected?.selectionReason ?? null,
        selectionNote: selected?.selectionNote ?? null,
        rates: toRateViews(rates, quoteOnly, now),
      };
    }),
    shipments: toShipments(packages, groups, quoteOnly, now),
  };
}

/** The multi-box rate sets that matter to the reader: the selected ones and those a live label bought. */
async function shipmentGroups(
  db: Db,
  packages: readonly ShipmentPackage[],
): Promise<ShipmentGroup[]> {
  if (packages.length < 2) return [];
  const labelKeys = packages.flatMap(({ label }) =>
    label && label.packages.length > 1
      ? [rateSetKey(label.packages.map((l) => l.package.number))]
      : [],
  );
  const sets = await db.rateSet.findMany({
    where: {
      key: { contains: "+" },
      packages: { some: { packageId: { in: packages.map((p) => p.id) } } },
      OR: [{ rates: { some: { selected: true } } }, { key: { in: labelKeys } }],
    },
    include: {
      packages: { select: { packageId: true } },
      rates: { include: rateViewInclude },
    },
  });
  return sets.map((set) => ({ ...set, packageIds: set.packages.map((m) => m.packageId) }));
}

/**
 * The providers whose rates can be quoted but not bought, from their accounts (a provider with no
 * account is treated as its default). Derived at read time so nothing is stored per rate.
 */
export async function quoteOnlyProviders(db: Db | DbTx): Promise<Set<ProviderId>> {
  const accounts = await db.shippingProviderAccount.findMany({
    select: { provider: true, config: true },
  });
  return new Set(
    providerIds.filter((id) => {
      const account = accounts.find((a) => a.provider === id);
      return !providerCanPurchase(id, account?.config);
    }),
  );
}
