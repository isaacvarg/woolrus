import type { CompletePickInput, CompletePickResult } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { unitOrderedAt, unitPriority } from "../combine/queries";
import { AppError } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { claimExpiryMinutes, claimUnit } from "../workflow/claims";
import { lockFirstUnit, lockUnit } from "../workflow/lock";
import { completeStage, transition } from "../workflow/service";
import { assertZoneAccess } from "../zones/access";

// Finishing a single order (SPEC-picking "Reads", decision 6): workflow's completePicking, then
// where the picker goes next, in one transaction. A gate failure or a stale version moves nothing.

export type CompletePickOptions = { now?: Date };

/**
 * Locks the first Pending order of the zone in queue order (priority desc, oldest first) that nobody
 * else holds a live claim on, with the rest of its unit (`lockFirstUnit`). SKIP LOCKED: a picker
 * finishing at the same moment takes the next one instead.
 * Refuses a zone the actor doesn't work in (SPEC-zones "Zone access").
 */
export async function lockNextPending(
  tx: DbTx,
  actor: Actor,
  zoneId: string,
  now: Date,
): Promise<{ id: string; version: number } | null> {
  await assertZoneAccess(tx, actor, zoneId);
  const cutoff = new Date(now.getTime() - (await claimExpiryMinutes(tx)) * 60_000);
  const unit = await lockFirstUnit(
    tx,
    async (tried) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM orders o
        LEFT JOIN order_groups g ON g.id = o.group_id
        WHERE o.status = 'PENDING' AND o.zone_id = ${zoneId}::uuid
          AND (o.claimed_by_id IS NULL OR o.claimed_by_id = ${actor.userId}::uuid OR o.claimed_at <= ${cutoff})
          -- A combined order is one unit: its lead stands for it, in its queue place.
          AND (g.id IS NULL OR g.lead_order_id = o.id)
          AND o.id <> ALL(${[...tried]}::uuid[])
        ORDER BY ${unitPriority} DESC, ${unitOrderedAt} ASC, o.id ASC
        LIMIT 1`;
      return row?.id ?? null;
    },
    ({ order, group }) =>
      order.status === "PENDING" &&
      order.zoneId === zoneId &&
      (group === null || group.leadOrderId === order.id) &&
      (order.claimedById === null ||
        order.claimedById === actor.userId ||
        (order.claimedAt !== null && order.claimedAt <= cutoff)),
  );
  return unit && { id: unit.order.id, version: unit.order.version };
}

/**
 * Completes picking, then by `after`: `queue` nothing more; `next` begins picking the next unclaimed
 * Pending order of the same zone and returns its id (null when none is left); `pack` claims the order in Packing for
 * the actor, and is refused where QA comes before packing.
 */
export async function completePick(
  db: Db,
  actor: Actor,
  { orderId, expectedVersion, after }: CompletePickInput,
  { now = new Date() }: CompletePickOptions = {},
): Promise<CompletePickResult> {
  assertCan(actor, "order.pick");
  if (after === "pack") assertCan(actor, "order.pack");

  return db.$transaction(async (tx) => {
    const finished = await completeStage(
      tx,
      actor,
      { orderId, expectedVersion, kind: "completePicking" },
      { now },
    );

    if (after === "pack") {
      // A pick → QA → pack zone sends the order to QA first (SPEC-zones).
      if (finished.status !== "PACKING")
        throw new AppError("CONFLICT", "errors.picking.packNotNext");
      // completePicking just cleared the claim, so there's nobody's claim to refuse over.
      await claimUnit(tx, actor, await lockUnit(tx, orderId), {
        action: "order.claim",
        live: false,
        now,
      });
      return { nextOrderId: null };
    }

    if (after === "next") {
      // The next order comes from the zone the picker is working in.
      const next = await lockNextPending(tx, actor, finished.zoneId, now);
      if (!next) return { nextOrderId: null };
      await transition(
        tx,
        actor,
        { orderId: next.id, expectedVersion: next.version, to: "PICKING", kind: "beginPicking" },
        { now },
      );
      return { nextOrderId: next.id };
    }

    return { nextOrderId: null };
  });
}
