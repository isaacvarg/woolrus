import type { CompletePackInput, CompletePackResult } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { unitOrderedAt, unitOrders, unitPriority } from "../combine/queries";
import { createTextNote } from "../notes/service";
import { type Actor, assertCan } from "../permissions";
import { formatWeight } from "../settings/format";
import { loadSettings } from "../settings/service";
import { toNumber } from "../units";
import { claimExpiryMinutes, claimUnit } from "../workflow/claims";
import { lockFirstUnit, lockUnit } from "../workflow/lock";
import { completeStage } from "../workflow/service";
import { assertZoneAccess } from "../zones/access";
import { verifyPackApproval } from "./approval";
import { loadCheckSettings } from "./check-inputs";

// Finishing an order (SPEC-packing "Finishing"): workflow's completePacking, the re-weigh notes,
// and where the packer goes next, in one transaction. A gate failure or a stale version moves
// nothing and writes no note.

export type CompletePackOptions = { now?: Date };

/**
 * Locks the first Packing order of the zone in queue order (priority desc, oldest first) that nobody
 * else holds a live claim on, with the rest of its unit (`lockFirstUnit`). SKIP LOCKED: a packer
 * finishing at the same moment takes the next one instead.
 * Refuses a zone the actor doesn't work in (SPEC-zones "Zone access").
 */
export async function lockNextPacking(
  tx: DbTx,
  actor: Actor,
  zoneId: string,
  now: Date,
): Promise<{ id: string } | null> {
  await assertZoneAccess(tx, actor, zoneId);
  const cutoff = new Date(now.getTime() - (await claimExpiryMinutes(tx)) * 60_000);
  const unit = await lockFirstUnit(
    tx,
    async (tried) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM orders o
        LEFT JOIN order_groups g ON g.id = o.group_id
        WHERE o.status = 'PACKING' AND o.zone_id = ${zoneId}::uuid
          AND (o.claimed_by_id IS NULL OR o.claimed_by_id = ${actor.userId}::uuid
            OR o.claimed_at IS NULL OR o.claimed_at <= ${cutoff})
          -- A combined order is one unit: its lead stands for it, in its queue place.
          AND (g.id IS NULL OR g.lead_order_id = o.id)
          AND o.id <> ALL(${[...tried]}::uuid[])
        ORDER BY ${unitPriority} DESC, ${unitOrderedAt} ASC, o.id ASC
        LIMIT 1`;
      return row?.id ?? null;
    },
    ({ order, group }) =>
      order.status === "PACKING" &&
      order.zoneId === zoneId &&
      (group === null || group.leadOrderId === order.id) &&
      (order.claimedById === null ||
        order.claimedById === actor.userId ||
        order.claimedAt === null ||
        order.claimedAt <= cutoff),
  );
  return unit && { id: unit.order.id };
}

/**
 * A package whose contents or box changed after it was weighed, and whose weight nobody re-checked
 * or confirmed, gets one internal note, so QA sees it on the package (SPEC-packing decision 5).
 */
async function noteStaleWeights(tx: DbTx, actor: Actor, orderId: string): Promise<void> {
  // While the re-weigh check is on, its saved trip tells QA; a note as well would say it twice.
  if ((await loadCheckSettings(tx)).packCheckWeightStale !== "OFF") return;
  const stale = await tx.package.findMany({
    where: { orderId, discardedAt: null, weightStale: true, weightOz: { not: null } },
    orderBy: { number: "asc" },
    select: { id: true, weightOz: true },
  });
  if (stale.length === 0) return;
  const { weightDisplay } = await loadSettings(tx);
  for (const pkg of stale) {
    const weight = formatWeight(toNumber(pkg.weightOz) ?? 0, weightDisplay, "en");
    const content = `Contents changed after weighing; weight ${weight} not re-checked`;
    // An order sent back to Packing and finished again, still unconfirmed, says it once.
    if (await tx.note.findFirst({ where: { packageId: pkg.id, content }, select: { id: true } })) {
      continue;
    }
    await createTextNote(tx, actor, { orderId, packageId: pkg.id, content });
  }
}

/** Completes packing, then by `after`: `queue` nothing more; `next` claims the next Packing order of the same zone. */
export async function completePack(
  db: Db,
  actor: Actor,
  { orderId, expectedVersion, after, approval }: CompletePackInput,
  { now = new Date() }: CompletePackOptions = {},
): Promise<CompletePackResult> {
  assertCan(actor, "order.pack");
  // Before the transaction, so a refused PIN counts even though nothing moves (SPEC-packing A1).
  const verified = await verifyPackApproval(db, actor, approval, now);

  return db.$transaction(async (tx) => {
    // To QA, or to Ready where QA came before packing (SPEC-zones).
    const finished = await completeStage(
      tx,
      actor,
      { orderId, expectedVersion, kind: "completePacking", approval: verified },
      { now },
    );
    // A combined order's packages are the lead's (SPEC-combined-orders "Packing").
    await noteStaleWeights(tx, actor, (await unitOrders(tx, orderId)).leadId);

    if (after === "next") {
      // The next order comes from the zone the packer is working in.
      const next = await lockNextPacking(tx, actor, finished.zoneId, now);
      if (!next) return { nextOrderId: null };
      // Already held by this transaction: the lock is taken again at once.
      await claimUnit(tx, actor, await lockUnit(tx, next.id), {
        action: "order.claim",
        live: false,
        now,
      });
      return { nextOrderId: next.id };
    }
    return { nextOrderId: null };
  });
}
