import type { DbTx, Prisma } from "@woolrus/db";
import { parcelShape } from "../carriers/groups";
import { choosePlan, type PlanPackage } from "../carriers/plans";
import { parcel, quoteOnlyProviders } from "../carriers/rates";

/** A package as the plan rule reads it: its number and parcel. */
export type PlanPackageInput = { id: string; number: number } & Parameters<typeof parcel>[0];

// QA's reads of the new form (SPEC-shipment-plans "QA"): rate sets for the rates chosen, label
// links for the labels bought. A box discarded by a repack leaves its sets: only packages still in
// the order count as a set's members.

/** A selected rate set: its packages still in the order, by number, and its selected rate. */
export type SelectedRateSet<R> = { id: string; key: string; packageIds: string[]; rate: R };

const memberSelect = {
  packageId: true,
  package: { select: { number: true, discardedAt: true } },
} as const satisfies Prisma.RateSetPackageSelect;

type Member = Prisma.RateSetPackageGetPayload<{ select: typeof memberSelect }>;

/** The members still in the order, by package number. */
const currentMembers = <M extends Member>(members: readonly M[]) =>
  members
    .filter((m) => m.package.discardedAt === null)
    .toSorted((a, b) => a.package.number - b.package.number);

/** A rate set's packages still in the order, by number, and the order they belong to. */
export async function rateSetPackages(tx: DbTx, rateSetId: string) {
  const set = await tx.rateSet.findUnique({
    where: { id: rateSetId },
    select: {
      packages: {
        select: {
          ...memberSelect,
          package: { select: { ...memberSelect.package.select, orderId: true } },
        },
      },
    },
  });
  const members = set ? currentMembers(set.packages) : [];
  const first = members[0];
  if (!first) return null;
  return {
    /** The packages' order: the lead's, in a combined order. */
    orderId: first.package.orderId,
    packageIds: members.map((m) => m.packageId),
  };
}

const selectedRateInclude = {
  carrier: true,
  service: true,
} as const satisfies Prisma.ShippingRateInclude;

export type SelectedRate = Prisma.ShippingRateGetPayload<{ include: typeof selectedRateInclude }>;

/**
 * The selected rate sets covering any of `packageIds`, by key, with their selected rate. A set
 * reaching a package not in `packageIds` keeps that package in its `packageIds`, so the plan check
 * sees it.
 */
export async function selectedRateSets(
  tx: DbTx,
  packageIds: readonly string[],
): Promise<SelectedRateSet<SelectedRate>[]> {
  if (packageIds.length === 0) return [];
  const sets = await tx.rateSet.findMany({
    where: {
      packages: { some: { packageId: { in: [...packageIds] } } },
      rates: { some: { selected: true } },
    },
    select: {
      id: true,
      key: true,
      packages: { select: memberSelect },
      rates: { where: { selected: true }, include: selectedRateInclude, take: 1 },
    },
    orderBy: { key: "asc" },
  });
  return sets.flatMap((set) => {
    const rate = set.rates[0];
    const members = currentMembers(set.packages);
    return rate && members.length > 0
      ? [{ id: set.id, key: set.key, packageIds: members.map((m) => m.packageId), rate }]
      : [];
  });
}

/** Which of `packageIds` have a live label, read through the label links. */
export async function labelledPackageIds(
  tx: DbTx,
  packageIds: readonly string[],
): Promise<Set<string>> {
  if (packageIds.length === 0) return new Set();
  const links = await tx.shippingLabelPackage.findMany({
    where: { packageId: { in: [...packageIds] }, live: true },
    select: { packageId: true },
  });
  return new Set(links.map((l) => l.packageId));
}

/**
 * The cheapest plan's total for `packages` (the order's unlabelled ones), by the rule the groups
 * job pre-selects with: each set at its cheapest purchasable, unexpired rate. Null when the sets
 * quoted for them can't cover them all.
 */
export async function cheapestPlanCents(
  tx: DbTx,
  orderId: string,
  packages: readonly PlanPackageInput[],
  now: Date,
): Promise<number | null> {
  if (packages.length === 0) return 0;
  const ids = packages.map((p) => p.id);
  const sets = await tx.rateSet.findMany({
    where: { orderId, packages: { every: { packageId: { in: ids } } } },
    include: {
      packages: { select: { packageId: true } },
      rates: { where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
    },
  });
  const planPackages: PlanPackage[] = packages.map((p) => {
    const size = parcel(p);
    return { id: p.id, number: p.number, ...(size && { shape: parcelShape(size) }) };
  });
  const planSets = sets.map((s) => ({
    id: s.id,
    key: s.key,
    packageIds: s.packages.map((m) => m.packageId),
    rates: s.rates,
  }));
  const { cheapest } = choosePlan(planPackages, planSets, await quoteOnlyProviders(tx));
  return cheapest?.totalCents ?? null;
}
