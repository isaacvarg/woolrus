import type { DbTx } from "@woolrus/db";
import { selectedRateSets } from "./shipments";

// The cost guard (SPEC-qa "Cost guard"): Complete QA asks before buying labels that cost far more
// than the customer paid for shipping. The thresholds are two settings; empty turns a check off.

export type CostGuardSettings = {
  /** Ask when the labels cost more than this many times the shipping charged. */
  ratio: number | { toNumber(): number } | null;
  /** Ask when the labels cost more than this and the customer paid nothing for shipping. */
  freeCents: number | null;
};

/** Whether the labels' cost needs a "Buy anyway?" before anything is bought. */
export function needsCostConfirmation(
  labelCostCents: number,
  chargedCents: number,
  { ratio, freeCents }: CostGuardSettings,
): boolean {
  if (chargedCents > 0) {
    if (ratio === null) return false;
    const factor = typeof ratio === "number" ? ratio : ratio.toNumber();
    return labelCostCents > factor * chargedCents;
  }
  return freeCents !== null && labelCostCents > freeCents;
}

/**
 * What the order's labels cost: each live label once, at its cost (its quote while the price isn't
 * known yet), read through the label links; and each selected rate set covering packages without
 * one, once, at its selected rate (SPEC-shipment-plans "QA").
 */
export async function labelCostCents(tx: DbTx, orderId: string): Promise<number> {
  const packages = await tx.package.findMany({
    where: { orderId, discardedAt: null },
    select: {
      id: true,
      labelLinks: {
        where: { live: true },
        select: { label: { select: { id: true, costCents: true, quotedAmountCents: true } } },
      },
    },
  });
  const labels = new Map(
    packages.flatMap((p) => p.labelLinks.map(({ label }) => [label.id, label] as const)),
  );
  const unlabelled = packages.filter((p) => p.labelLinks.length === 0).map((p) => p.id);
  const sets = await selectedRateSets(tx, unlabelled);
  let sum = 0;
  for (const label of labels.values()) sum += label.costCents ?? label.quotedAmountCents ?? 0;
  for (const set of sets) sum += set.rate.amountCents;
  return sum;
}
