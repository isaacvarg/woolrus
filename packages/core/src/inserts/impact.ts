import type { InsertRule, InsertSaveImpact } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { claimExpiryMinutes } from "../workflow/claims";
import { enqueueEvaluate, isEvaluable, untouchedOrderWhere } from "./jobs";

// A rule save's impact (SPEC-inserts "UI"): how many untouched open orders `inserts.evaluate` will
// decide the rule on. Counted on the save's transaction, after its writes, so it describes the rule
// as saved; the job is queued on the same transaction.

export const noEvaluation: InsertSaveImpact = { willEvaluate: 0 };

/**
 * Whether an edit changes which orders the rule may add to: enabling it, or changing its
 * conditions, chance, window, first-order flag or caps. A rename, a new insert or quantity, the
 * stock, exclusive and customs settings don't: orders already decided keep their outcome anyway.
 */
export function reachesNewOrders(before: InsertRule, after: InsertRule): boolean {
  const time = (d: Date | null) => d?.getTime() ?? null;
  return (
    (after.enabled && !before.enabled) ||
    JSON.stringify(before.conditions) !== JSON.stringify(after.conditions) ||
    before.chancePercent !== after.chancePercent ||
    time(before.startsAt) !== time(after.startsAt) ||
    time(before.endsAt) !== time(after.endsAt) ||
    before.firstOrderOnly !== after.firstOrderOnly ||
    before.maxPer24h !== after.maxPer24h ||
    before.maxPer7d !== after.maxPer7d ||
    before.maxTotal !== after.maxTotal
  );
}

/**
 * Queues `inserts.evaluate` for the rule just saved, when it can add anything now, and counts the
 * orders it will walk. A disabled, archived or out-of-window rule queues nothing.
 */
export async function evaluateSavedRule(
  tx: DbTx,
  ruleId: string,
  now: Date,
): Promise<InsertSaveImpact> {
  const rule = await tx.insertRule.findUniqueOrThrow({ where: { id: ruleId } });
  if (!isEvaluable(rule, now)) return noEvaluation;
  await enqueueEvaluate(tx, ruleId);
  const expiryMinutes = await claimExpiryMinutes(tx);
  const willEvaluate = await tx.order.count({
    where: untouchedOrderWhere(ruleId, { expiryMinutes, now }),
  });
  return { willEvaluate };
}
