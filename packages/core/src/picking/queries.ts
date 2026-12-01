import {
  type BatchSuggestions,
  PICK_CANDIDATE_LIMIT,
  type PickGroupCards,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import type { Actor, UserActor } from "../permissions";
import { loadSettings } from "../settings/service";
import { queueOrderBy } from "../workflow/queries";
import { assertZoneAccess } from "../zones/access";
import { assertMayPick, batchInclude, closeIfSpent } from "./batches";
import { assignPickGroups, type GroupOrder } from "./group-assign";
import { readPickGroups } from "./groups";
import { activeQuantity, isWorkLine, lineInclude } from "./service";
import { shelfKey } from "./shelf";
import { suggestBatches } from "./suggest";

// Suggested batches and pick groups reads (SPEC-picking A1 "Reads", A2 "Pick groups"). Built on
// every read and never stored: a batch made from one is just a batch (A1 decision 4).

/** Well over a day's queue (50–200 orders, A1 assumption 7) while keeping the read bounded (A2). */
export const SUGGESTION_CANDIDATES = PICK_CANDIDATE_LIMIT;

export type SuggestionOptions = { now?: Date };

/** `lineInclude` plus the product's Lumexia item type, which pick group filters read. */
const candidateLineInclude = {
  ...lineInclude,
  product: {
    select: { ...lineInclude.product.select, lumexiaItemTypeId: true },
  },
} as const satisfies Prisma.OrderItemInclude;

export type Candidates = { orders: GroupOrder[]; truncated: boolean };

/**
 * Pending orders `createBatch` would take for the actor: no live claim by anyone else. In queue
 * order, the first `SUGGESTION_CANDIDATES` of them (`truncated` when there were more); those with
 * nothing to pick are then dropped, since there's nothing to walk for.
 */
export async function listSuggestionCandidates(
  tx: DbTx,
  actor: UserActor,
  zoneId: string,
  expiryMinutes: number,
  now: Date,
): Promise<Candidates> {
  const cutoff = new Date(now.getTime() - expiryMinutes * 60_000);
  const orders = await tx.order.findMany({
    where: {
      status: "PENDING",
      zoneId,
      OR: [
        { claimedById: null },
        { claimedById: actor.userId },
        { claimedAt: null },
        { claimedAt: { lte: cutoff } },
      ],
    },
    orderBy: [...queueOrderBy],
    // One more than the cap tells whether the cap was hit.
    take: SUGGESTION_CANDIDATES + 1,
    select: {
      id: true,
      number: true,
      version: true,
      orderedAt: true,
      items: { include: candidateLineInclude, orderBy: { id: "asc" } },
    },
  });
  const truncated = orders.length > SUGGESTION_CANDIDATES;
  return {
    truncated,
    orders: orders
      .slice(0, SUGGESTION_CANDIDATES)
      .map(({ items, ...order }) => ({
        ...order,
        lines: items.filter(isWorkLine).map((row) => ({
          key: shelfKey(row),
          name: row.name,
          quantity: activeQuantity(row),
          variationWeightOz: row.variation?.weightOz?.toNumber() ?? null,
          productWeightOz: row.product?.weightOz?.toNumber() ?? null,
          sku: row.variation?.sku || row.product?.sku || row.sku || null,
          lumexiaItemTypeId: row.product?.lumexiaItemTypeId ?? null,
        })),
      }))
      .filter((order) => order.lines.length > 0),
  };
}

/**
 * The actor's open batch, which makes `createBatch` refuse a second one. A batch with nothing live
 * left is closed on this read, as on any batch read, so it doesn't block the cards.
 */
async function openBatchOf(tx: DbTx, actor: UserActor, expiry: number, now: Date) {
  const open = await tx.pickBatch.findFirst({
    where: { ownerId: actor.userId, closedAt: null },
    include: batchInclude,
  });
  return open && !(await closeIfSpent(tx, open, expiry, now))
    ? { id: open.id, number: open.number }
    : null;
}

/** Suggestions come from one zone's Pending queue, which the actor must work in (SPEC-zones). */
export async function getBatchSuggestions(
  db: Db,
  actor: Actor,
  { zoneId }: { zoneId: string },
  { now = new Date() }: SuggestionOptions = {},
): Promise<BatchSuggestions> {
  assertMayPick(actor);
  return db.$transaction(async (tx) => {
    await assertZoneAccess(tx, actor, zoneId);
    const settings = await loadSettings(tx);
    const expiry = settings.claimExpiryMinutes;
    const openBatch = await openBatchOf(tx, actor, expiry, now);
    const { orders } = await listSuggestionCandidates(tx, actor, zoneId, expiry, now);
    return {
      openBatch,
      suggestions: suggestBatches(orders, {
        maxOrders: settings.pickBatchMaxOrders,
        count: settings.pickBatchSuggestionCount,
        maxWeightOz: settings.pickBatchMaxWeightOz,
      }),
    };
  });
}

/**
 * One zone's Pending orders sorted into the admin's pick groups, then the catch-all (SPEC-picking
 * A2 "Pick groups"). The same candidates as suggestions; groups are global (A2 decision 6).
 */
export async function getPickGroups(
  db: Db,
  actor: Actor,
  { zoneId }: { zoneId: string },
  { now = new Date() }: SuggestionOptions = {},
): Promise<PickGroupCards> {
  assertMayPick(actor);
  return db.$transaction(async (tx) => {
    await assertZoneAccess(tx, actor, zoneId);
    const settings = await loadSettings(tx);
    const expiry = settings.claimExpiryMinutes;
    const openBatch = await openBatchOf(tx, actor, expiry, now);
    const { orders, truncated } = await listSuggestionCandidates(tx, actor, zoneId, expiry, now);
    const groups = await readPickGroups(tx);
    return {
      openBatch,
      truncated,
      catchAllName: settings.pickGroupCatchAllName,
      groups: assignPickGroups(orders, groups, {
        allowMultiple: settings.pickGroupsAllowMultiple,
        maxOrders: settings.pickBatchMaxOrders,
        maxWeightOz: settings.pickBatchMaxWeightOz,
      }),
    };
  });
}
