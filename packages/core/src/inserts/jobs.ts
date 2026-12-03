import type { Db, DbTx, Prisma } from "@woolrus/db";
import { enqueue } from "../enqueue";
import { type JobPayloads, queues } from "../jobs";
import { worked } from "../kits/resolvable";
import { bumpGroup } from "../sync/apply";
import { claimExpiryMinutes } from "../workflow/claims";
import { lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { recomputePriorities } from "../workflow/priority-rules";
import { evaluateInserts } from "./evaluate";

// New and changed rules (SPEC-inserts "Evaluation"): a rule created, enabled, restored, or with
// its conditions, chance, window, first-order flag or caps changed is decided on the untouched open
// orders that have no decision for it yet. Decided orders keep their outcome; worked ones are left.

/** Orders per page of the walk. */
export const EVALUATE_PAGE = 100;

/**
 * The open orders `rule` may still be decided on: Pending, with no live claim, nothing on any line
 * picked, packed, QA-verified, voided or noted (the kits resolvability rule, for the whole order),
 * and no decision for the rule.
 */
export function untouchedOrderWhere(
  ruleId: string,
  { expiryMinutes, now }: { expiryMinutes: number; now: Date },
) {
  return {
    status: "PENDING",
    insertDecisions: { none: { ruleId } },
    items: { none: worked },
    // `isClaimLive`, negated: no claim, or one older than the expiry.
    OR: [
      { claimedById: null },
      { claimedAt: null },
      { claimedAt: { lte: new Date(now.getTime() - expiryMinutes * 60_000) } },
    ],
  } satisfies Prisma.OrderWhereInput;
}

/** Whether the rule can add anything now: enabled, active, and `now` in its window. */
export function isEvaluable(
  rule: {
    enabled: boolean;
    archivedAt: Date | null;
    startsAt: Date | null;
    endsAt: Date | null;
  },
  now: Date,
): boolean {
  return (
    rule.enabled &&
    rule.archivedAt === null &&
    (rule.startsAt === null || rule.startsAt <= now) &&
    (rule.endsAt === null || rule.endsAt >= now)
  );
}

/** Queues the rule's evaluation on the caller's transaction, so it runs only if the save commits. */
export async function enqueueEvaluate(tx: DbTx, ruleId: string): Promise<void> {
  await enqueue(tx, queues.insertsEvaluate, { ruleId });
}

export type EvaluateResult = { orders: number; added: number; failed: number };

/**
 * Walks the untouched open orders with no decision for the rule, in pages of `EVALUATE_PAGE`, and
 * decides it on each in its own transaction under the order's lock (a combined order's group
 * lock). Idempotent: a decided order drops out of the walk, so a second run writes nothing. A rule
 * since disabled, archived or out of its window decides nothing. An order that fails doesn't stop
 * the rest; the job then throws, so the retry picks it up.
 */
export async function runEvaluateJob(
  db: Db,
  { ruleId }: JobPayloads[typeof queues.insertsEvaluate],
  { now = new Date() }: { now?: Date } = {},
): Promise<EvaluateResult> {
  const result: EvaluateResult = { orders: 0, added: 0, failed: 0 };
  const rule = await db.insertRule.findUnique({ where: { id: ruleId } });
  if (!rule || !isEvaluable(rule, now)) return result;

  const expiryMinutes = await claimExpiryMinutes(db);
  let firstError: unknown;
  let after: string | undefined;
  for (;;) {
    const page = await db.order.findMany({
      where: {
        ...untouchedOrderWhere(ruleId, { expiryMinutes, now }),
        ...(after && { id: { gt: after } }),
      },
      orderBy: { id: "asc" },
      take: EVALUATE_PAGE,
      select: { id: true },
    });
    for (const { id } of page) {
      result.orders++;
      try {
        if (await evaluateOrder(db, id, ruleId, now)) result.added++;
      } catch (error) {
        result.failed++;
        firstError ??= error;
      }
    }
    if (page.length < EVALUATE_PAGE) break;
    after = page.at(-1)?.id;
  }
  if (result.failed > 0) {
    throw new Error(`inserts.evaluate: ${result.failed} of ${result.orders} orders failed`, {
      cause: firstError,
    });
  }
  return result;
}

/** Decides the rule on one order, rechecked under its lock. True when the insert was added. */
async function evaluateOrder(db: Db, orderId: string, ruleId: string, now: Date) {
  return db.$transaction(async (tx) => {
    // Settings before the order lock, as the workflow does, so the two can't deadlock.
    const expiryMinutes = await claimExpiryMinutes(tx);
    const { order, group } = await lockUnit(tx, orderId);
    // Claimed, worked or decided since the page was read.
    const untouched = await tx.order.count({
      where: { id: orderId, ...untouchedOrderWhere(ruleId, { expiryMinutes, now }) },
    });
    if (untouched === 0) return false;

    const decided = await evaluateInserts(tx, orderId, { ruleIds: [ruleId], now });
    if (!decided.some((d) => d.outcome === "ADDED")) return false;
    // The order gained lines under any open screen: make it stale, as a store edit does.
    await tx.order.update({ where: { id: orderId }, data: { version: { increment: 1 } } });
    await bumpGroup(tx, group);
    await recomputePriorities(tx, { orderIds: [orderId], now });
    await notifyOrderChanged(tx, { id: orderId, status: order.status });
    return true;
  });
}
