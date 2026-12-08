import { AppError } from "../errors";

// The plan check (SPEC-shipment-plans "Model and constraints"): the selected rate sets must
// partition the order's packages without a live label. It can't be one SQL constraint, so core
// checks it on every selection, the verified gate counts it per package, and purchase relies on
// that gate. Pure.

/** A selected rate set, by the packages it covers. */
export type CoveringSet = { packageIds: readonly string[] };

/** How many of `sets` cover each of `packageIds` (0 when none). */
export function coverage(
  packageIds: readonly string[],
  sets: readonly CoveringSet[],
): Map<string, number> {
  const counts = new Map(packageIds.map((id) => [id, 0]));
  for (const set of sets) {
    for (const id of set.packageIds) {
      const count = counts.get(id);
      if (count !== undefined) counts.set(id, count + 1);
    }
  }
  return counts;
}

export type PlanGaps = {
  /** Packages no set covers. */
  uncovered: string[];
  /** Packages two or more sets cover. */
  repeated: string[];
  /** Packages a set covers that aren't in the plan (labelled, discarded, or another order's). */
  outside: string[];
};

/** What keeps `sets` from partitioning `packageIds`; every list empty when they do. */
export function planGaps(packageIds: readonly string[], sets: readonly CoveringSet[]): PlanGaps {
  const counts = coverage(packageIds, sets);
  const inPlan = new Set(packageIds);
  return {
    uncovered: packageIds.filter((id) => counts.get(id) === 0),
    repeated: packageIds.filter((id) => (counts.get(id) ?? 0) > 1),
    outside: [...new Set(sets.flatMap((s) => s.packageIds.filter((id) => !inPlan.has(id))))],
  };
}

/**
 * Refuses (`errors.qa.planIncomplete`) sets that don't partition `packageIds`: a package covered
 * twice, a set reaching outside them, or (unless `allowUncovered`) a package left out. Choosing one
 * shipment's rate passes `allowUncovered`, since another package may have no rate to select yet.
 */
export function assertPlan(
  packageIds: readonly string[],
  sets: readonly CoveringSet[],
  { allowUncovered = false }: { allowUncovered?: boolean } = {},
): void {
  const gaps = planGaps(packageIds, sets);
  if (
    gaps.repeated.length > 0 ||
    gaps.outside.length > 0 ||
    (!allowUncovered && gaps.uncovered.length > 0)
  ) {
    throw new AppError("CONFLICT", "errors.qa.planIncomplete");
  }
}
