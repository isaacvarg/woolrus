import type { BatchSuggestions } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import type { Actor, UserActor } from "../permissions";
import { loadSettings } from "../settings/service";
import { queueOrderBy } from "../workflow/queries";
import { assertZoneAccess } from "../zones/access";
import { assertMayPick, batchInclude, closeIfSpent } from "./batches";
import { activeQuantity, isWorkLine, lineInclude } from "./service";
import { shelfKey } from "./shelf";
import { type SuggestionOrder, suggestBatches } from "./suggest";

// Suggested batches read (SPEC-picking A1, "Reads"). Built on every read and never stored: a batch
// made from one is just a batch (A1 decision 4).

/** Enough for a day's queue (50–200 orders, A1 assumption 7) while keeping the read bounded. */
export const SUGGESTION_CANDIDATES = 200;

export type SuggestionOptions = { now?: Date };

/**
 * Pending orders `createBatch` would take for the actor: no live claim by anyone else. In queue
 * order, the first `SUGGESTION_CANDIDATES` of them; those with nothing to pick are then dropped,
 * since there's nothing to walk for. A combined order is one candidate (SPEC-combined-orders
 * "Queues and lists"): its lead's id, number and version, its earliest order date and every
 * member's lines, at its first member's place in the queue.
 */
export async function listSuggestionCandidates(
  tx: DbTx,
  actor: UserActor,
  zoneId: string,
  expiryMinutes: number,
  now: Date,
): Promise<SuggestionOrder[]> {
  const cutoff = new Date(now.getTime() - expiryMinutes * 60_000);
  const select = {
    id: true,
    number: true,
    version: true,
    orderedAt: true,
    groupId: true,
    group: { select: { leadOrderId: true } },
    items: { include: lineInclude, orderBy: { id: "asc" } },
  } as const;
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
    take: SUGGESTION_CANDIDATES,
    select,
  });
  // Members past the cut still ride with their combined order.
  const groupIds = [...new Set(orders.flatMap((o) => (o.groupId ? [o.groupId] : [])))];
  const rest =
    groupIds.length === 0
      ? []
      : await tx.order.findMany({
          where: { groupId: { in: groupIds }, id: { notIn: orders.map((o) => o.id) } },
          select,
        });

  const units = new Map<string, (typeof orders)[number][]>();
  for (const order of [...orders, ...rest]) {
    const key = order.groupId ?? order.id;
    units.set(key, [...(units.get(key) ?? []), order]);
  }
  return [...units.values()]
    .map((members) => {
      const first = members[0] as (typeof members)[number];
      const lead = members.find((m) => m.id === first.group?.leadOrderId) ?? first;
      return {
        id: lead.id,
        number: lead.number,
        version: lead.version,
        orderedAt: members.reduce((a, m) => (m.orderedAt < a ? m.orderedAt : a), first.orderedAt),
        items: members.flatMap((m) => m.items),
      };
    })
    .map(({ items, ...order }) => ({
      ...order,
      lines: items.filter(isWorkLine).map((row) => ({
        key: shelfKey(row),
        name: row.name,
        quantity: activeQuantity(row),
        variationWeightOz: row.variation?.weightOz?.toNumber() ?? null,
        productWeightOz: row.product?.weightOz?.toNumber() ?? null,
      })),
    }))
    .filter((order) => order.lines.length > 0);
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
    // A batch with nothing live left is closed on this read, as on any batch read, so it doesn't
    // block the cards: createBatch would close it anyway.
    const open = await tx.pickBatch.findFirst({
      where: { ownerId: actor.userId, closedAt: null },
      include: batchInclude,
    });
    const openBatch =
      open && !(await closeIfSpent(tx, open, expiry, now))
        ? { id: open.id, number: open.number }
        : null;

    const candidates = await listSuggestionCandidates(tx, actor, zoneId, expiry, now);
    return {
      openBatch,
      suggestions: suggestBatches(candidates, {
        maxOrders: settings.pickBatchMaxOrders,
        count: settings.pickBatchSuggestionCount,
        maxWeightOz: settings.pickBatchMaxWeightOz,
      }),
    };
  });
}
