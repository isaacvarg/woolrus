import type { DbTx, Prisma, RatesStatus } from "@woolrus/db";

// Rate sets (SPEC-shipment-plans "Concepts"): a set of an order's packages quoted as one shipment.
// A single-package set is today's per-package quote.

/** A set's key: its package numbers, ascending, joined with `+` ("1+2"). Unique per order. */
export function rateSetKey(packageNumbers: readonly number[]): string {
  return [...packageNumbers].sort((a, b) => a - b).join("+");
}

export type SingleRateSetInput = {
  orderId: string;
  packageId: string;
  packageNumber: number;
  generation: number;
  ratesStatus: RatesStatus;
  rateErrors: Prisma.InputJsonValue;
  fetchedAt: Date;
};

/**
 * Creates a package's single-package rate set, or brings it to this fetch's state, and returns its
 * id. The caller replaces the set's rates.
 */
export async function upsertSingleRateSet(tx: DbTx, input: SingleRateSetInput): Promise<string> {
  const key = rateSetKey([input.packageNumber]);
  const state = {
    generation: input.generation,
    ratesStatus: input.ratesStatus,
    rateErrors: input.rateErrors,
    fetchedAt: input.fetchedAt,
  };
  const set = await tx.rateSet.upsert({
    where: { orderId_key: { orderId: input.orderId, key } },
    create: { orderId: input.orderId, key, ...state },
    update: state,
    select: { id: true },
  });
  await tx.rateSetPackage.createMany({
    data: [{ rateSetId: set.id, packageId: input.packageId }],
    skipDuplicates: true,
  });
  return set.id;
}
