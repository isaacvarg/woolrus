import type { Db, DbTx, Prisma } from "@woolrus/db";
import { enqueue } from "../enqueue";
import { type JobPayloads, queues } from "../jobs";
import { bumpGroup } from "../sync/apply";
import { claimExpiryMinutes } from "../workflow/claims";
import { lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { recomputePriorities } from "../workflow/priority-rules";
import { resolvableLineIds } from "./resolvable";
import { resolveLines } from "./resolve";

// Re-resolution (SPEC-kits "Re-resolution"): after a kit is created, its components edited, or it
// is archived or restored, the untouched orders follow it. Worked lines keep their components and
// show as out of date (`kitLineFields`).

/** Orders per page of the walk. */
export const RERESOLVE_PAGE = 100;

/**
 * Queues the re-resolution of `kitId`'s lines on the caller's transaction, so it runs only if the
 * kit change commits.
 */
export async function enqueueReresolve(tx: DbTx, kitId: string): Promise<void> {
  await enqueue(tx, queues.kitsReresolve, { kitId });
}

/** The store lines a change to `kitId` may reach: the ones it built, and the ones on its source. */
export function reresolveLineMatch(
  kitId: string,
  kit: { sourceProductId: string | null; sourceVariationId: string | null },
) {
  return {
    wooLineItemId: { not: null },
    OR: [
      { kitId },
      ...(kit.sourceVariationId ? [{ variationId: kit.sourceVariationId }] : []),
      ...(kit.sourceProductId ? [{ productId: kit.sourceProductId }] : []),
    ],
  } satisfies Prisma.OrderItemWhereInput;
}

export type ReresolveResult = { orders: number; updated: number; failed: number };

/**
 * Walks the pending orders with a store line the kit built or that is on its source (the old
 * source's lines carry the kit, so a moved source reaches both), in pages of `RERESOLVE_PAGE`.
 * Each order is re-resolved in its own transaction under its unit's lock (a combined order's
 * group lock), and only its resolvable lines change. Idempotent: a second run writes nothing. An
 * order that fails doesn't stop the rest; the job then throws, so the retry picks it up.
 */
export async function runReresolveJob(
  db: Db,
  { kitId }: JobPayloads[typeof queues.kitsReresolve],
  { now = new Date() }: { now?: Date } = {},
): Promise<ReresolveResult> {
  const kit = await db.kit.findUnique({
    where: { id: kitId },
    select: { sourceProductId: true, sourceVariationId: true },
  });
  const result: ReresolveResult = { orders: 0, updated: 0, failed: 0 };
  if (!kit) return result;

  const lineMatch = reresolveLineMatch(kitId, kit);

  let firstError: unknown;
  let after: string | undefined;
  for (;;) {
    const page = await db.order.findMany({
      where: {
        status: "PENDING",
        ...(after && { id: { gt: after } }),
        items: { some: lineMatch },
      },
      orderBy: { id: "asc" },
      take: RERESOLVE_PAGE,
      select: { id: true },
    });
    for (const { id } of page) {
      result.orders++;
      try {
        if (await reresolveOrder(db, id, lineMatch, now)) result.updated++;
      } catch (error) {
        result.failed++;
        firstError ??= error;
      }
    }
    if (page.length < RERESOLVE_PAGE) break;
    after = page.at(-1)?.id;
  }
  if (result.failed > 0) {
    throw new Error(`kits.reresolve: ${result.failed} of ${result.orders} orders failed`, {
      cause: firstError,
    });
  }
  return result;
}

async function reresolveOrder(
  db: Db,
  orderId: string,
  lineMatch: Prisma.OrderItemWhereInput,
  now: Date,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    // Settings before the order lock, as the workflow does, so the two can't deadlock.
    await claimExpiryMinutes(tx);
    const { order, group } = await lockUnit(tx, orderId);
    const resolvable = await resolvableLineIds(tx, orderId, now);
    if (resolvable.size === 0) return false;
    const lines = await tx.orderItem.findMany({
      // Store lines only: an inserted kit line keeps the components it was added with.
      where: { orderId, id: { in: [...resolvable] }, wooLineItemId: { not: null }, ...lineMatch },
      select: { id: true },
    });
    if (lines.length === 0) return false;

    const changed = await resolveLines(tx, orderId, { lineIds: lines.map((l) => l.id), now });
    if (changed.length === 0) return false;
    // The order's lines changed under any open screen: make it stale, as a store edit does.
    await tx.order.update({ where: { id: orderId }, data: { version: { increment: 1 } } });
    await bumpGroup(tx, group);
    await recomputePriorities(tx, { orderIds: [orderId], now });
    await notifyOrderChanged(tx, { id: orderId, status: order.status });
    return true;
  });
}
