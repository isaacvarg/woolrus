import {
  COMBINE_MAX_ORDERS,
  type CombineDismissInput,
  type CombineSuggestion,
  type CombineSuggestionOrder,
  type CombineWarning,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { AppError, forbidden } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { floorLineSql } from "../workflow/floor-lines";
import { liveLabelStatuses } from "../workflow/gates";

// Combine suggestions (SPEC-combined-orders "Address key and suggestions"): open orders with the
// same address key in the same non-freight zone, not on hold and with no live label. A set needs a
// Pending order that isn't combined yet: with other ungrouped orders it is "Combine", with a live
// group it is "Add to #lead". Suggestions never act by themselves; an Admin combines or dismisses.

type Candidate = CombineSuggestionOrder & {
  groupId: string | null;
  addressKey: string;
  zoneId: string;
  customerEmail: string | null;
};

/** The suggestions, the oldest first. Dismissed sets are left out until a new order joins them. */
export async function suggestCombines(db: Db | DbTx, actor: Actor): Promise<CombineSuggestion[]> {
  assertCan(actor, "order.combine");
  const candidates = await loadCandidates(db);
  if (candidates.length === 0) return [];

  // A label on any member (the lead owns a group's packages) keeps the whole set out.
  const labelled = new Set(
    (
      await db.package.findMany({
        where: {
          orderId: { in: candidates.map((c) => c.id) },
          labels: { some: { status: { in: [...liveLabelStatuses] } } },
        },
        select: { orderId: true },
      })
    ).map((p) => p.orderId),
  );
  const groups = await liveGroups(
    db,
    candidates.flatMap((c) => (c.groupId ? [c.groupId] : [])),
  );
  const dismissed = await dismissedPairs(
    db,
    candidates.map((c) => c.id),
  );

  const buckets = groupBy(candidates, (c) => `${c.zoneId}|${c.addressKey}`);
  const suggestions: CombineSuggestion[] = [];
  for (const bucket of buckets.values()) {
    const ungrouped = bucket.filter((c) => c.groupId === null && !labelled.has(c.id));
    const pending = ungrouped.filter((c) => c.status === "PENDING");
    if (pending.length === 0) continue;

    const grouped = groupBy(
      bucket.filter((c) => c.groupId !== null),
      (c) => c.groupId as string,
    );
    const addTo = [...grouped].filter(([groupId, members]) => {
      const group = groups.get(groupId);
      // Every member must be here: one on hold, elsewhere or at another address keeps it out.
      return (
        group !== undefined &&
        members.length === group.memberCount &&
        !members.some((m) => labelled.has(m.id))
      );
    });

    // A set never exceeds COMBINE_MAX_ORDERS, which combining would refuse: it offers the oldest
    // orders that fit, and a full group gets no Add suggestion.
    const sets: { group: CombineSuggestion["group"]; orders: Candidate[] }[] = addTo.length
      ? addTo.flatMap(([groupId, members]) => {
          const group = groups.get(groupId) as LiveGroup;
          const room = COMBINE_MAX_ORDERS - members.length;
          if (room <= 0) return [];
          const lead = members.find((m) => m.id === group.leadOrderId);
          return {
            group: { id: groupId, version: group.version, leadNumber: lead?.number ?? "" },
            orders: [
              ...members.toSorted(
                (a, b) =>
                  Number(b.id === group.leadOrderId) - Number(a.id === group.leadOrderId) ||
                  byDate(a, b),
              ),
              ...pending.slice(0, room),
            ],
          };
        })
      : ungrouped.length >= 2
        ? [{ group: null, orders: oldestWithPending(ungrouped, pending) }]
        : [];

    for (const set of sets) {
      if (isDismissed(set.orders, dismissed)) continue;
      suggestions.push({
        group: set.group,
        orders: set.orders.map(toOrder),
        warnings: warningsOf(set.orders),
      });
    }
  }
  return suggestions.toSorted(
    (a, b) => oldest(a) - oldest(b) || (a.orders[0]?.id ?? "").localeCompare(b.orders[0]?.id ?? ""),
  );
}

/**
 * Hides a suggestion: stores every pair of its orders that aren't already combined together. A set
 * stays hidden while all its pairs are stored, so a new order joining it brings it back.
 */
export async function dismissCombine(
  db: Db,
  actor: Actor,
  { orderIds }: CombineDismissInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<{ ok: true }> {
  assertCan(actor, "order.combine");
  const dismissedById = actor.userId;
  if (dismissedById === null) throw forbidden();
  const ids = [...new Set(orderIds)];
  const orders = await db.order.findMany({
    where: { id: { in: ids } },
    select: { id: true, groupId: true },
  });
  if (orders.length !== ids.length || ids.length < 2) {
    throw new AppError("BAD_REQUEST", "errors.validation", { orderIds: "errors.field.invalid" });
  }
  const data = pairsOf(orders).map(([orderAId, orderBId]) => ({
    orderAId,
    orderBId,
    dismissedById,
    dismissedAt: now,
  }));
  if (data.length > 0) await db.combineDismissal.createMany({ data, skipDuplicates: true });
  return { ok: true };
}

/** Open, keyed, non-freight orders not on hold whose key and zone a Pending ungrouped order shares. */
async function loadCandidates(db: Db | DbTx): Promise<Candidate[]> {
  return db.$queryRaw<Candidate[]>`
    WITH open AS (
      SELECT o.*, count(*) OVER (PARTITION BY o.address_key, o.zone_id) AS peers
      FROM orders o JOIN zones z ON z.id = o.zone_id
      WHERE o.address_key IS NOT NULL AND z.shipping_mode <> 'FREIGHT'
        AND o.status NOT IN ('COMPLETED', 'CANCELLED', 'ON_HOLD')
    ),
    keys AS (
      SELECT address_key, zone_id FROM open
      WHERE status = 'PENDING' AND group_id IS NULL
      GROUP BY address_key, zone_id
    )
    SELECT o.id, o.number, o.customer_name AS "customerName",
      o.pii_redacted_at IS NOT NULL AS "piiRedacted", o.status::text AS status,
      o.ordered_at AS "orderedAt", o.shipping_method AS "shippingMethod",
      o.customer_email AS "customerEmail", o.version, o.group_id AS "groupId",
      o.address_key AS "addressKey", o.zone_id AS "zoneId",
      COALESCE((
        SELECT SUM(GREATEST(i.quantity - COALESCE((
          SELECT SUM(v.quantity) FROM item_voids v
          WHERE v.order_item_id = i.id AND v.undone_at IS NULL
        ), 0), 0))
        FROM order_items i LEFT JOIN products p ON p.id = i.product_id
        WHERE i.order_id = o.id AND ${floorLineSql}
      ), 0)::int AS "itemCount"
    FROM open o JOIN keys k ON k.address_key = o.address_key AND k.zone_id = o.zone_id
    WHERE o.peers > 1
    ORDER BY o.ordered_at, o.id`;
}

type LiveGroup = { leadOrderId: string; version: number; memberCount: number };

async function liveGroups(db: Db | DbTx, groupIds: string[]): Promise<Map<string, LiveGroup>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db.orderGroup.findMany({
    where: { id: { in: [...new Set(groupIds)] }, dissolvedAt: null },
    select: { id: true, leadOrderId: true, version: true, _count: { select: { members: true } } },
  });
  return new Map(
    rows.map((g) => [
      g.id,
      { leadOrderId: g.leadOrderId, version: g.version, memberCount: g._count.members },
    ]),
  );
}

async function dismissedPairs(db: Db | DbTx, orderIds: string[]): Promise<Set<string>> {
  const rows = await db.combineDismissal.findMany({
    where: { orderAId: { in: orderIds }, orderBId: { in: orderIds } },
    select: { orderAId: true, orderBId: true },
  });
  return new Set(rows.map((r) => `${r.orderAId}|${r.orderBId}`));
}

/** The pairs a dismissal covers, the lower id first: none between two members of one group. */
function pairsOf(orders: { id: string; groupId: string | null }[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [i, a] of orders.entries()) {
    for (const b of orders.slice(i + 1)) {
      if (a.groupId !== null && a.groupId === b.groupId) continue;
      pairs.push(a.id < b.id ? [a.id, b.id] : [b.id, a.id]);
    }
  }
  return pairs;
}

function isDismissed(orders: Candidate[], dismissed: Set<string>): boolean {
  const pairs = pairsOf(orders);
  return pairs.length > 0 && pairs.every(([a, b]) => dismissed.has(`${a}|${b}`));
}

function warningsOf(orders: Candidate[]): CombineWarning[] {
  const warnings: CombineWarning[] = [];
  const distinct = (values: (string | null)[]) =>
    new Set(values.flatMap((v) => (v?.trim() ? [v.trim().toLowerCase()] : []))).size > 1;
  if (distinct(orders.map((o) => o.shippingMethod))) warnings.push("shippingMethod");
  if (distinct(orders.map((o) => o.customerEmail))) warnings.push("customerEmail");
  if (orders.some((o) => o.status !== "PENDING")) warnings.push("pastPending");
  return warnings;
}

function toOrder({
  groupId,
  addressKey: _,
  zoneId: __,
  customerEmail: ___,
  ...order
}: Candidate): CombineSuggestionOrder {
  return { ...order, inGroup: groupId !== null };
}

/** `Map.groupBy`, which the worker's ES target doesn't have yet. */
function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

/**
 * The oldest `COMBINE_MAX_ORDERS` of `ungrouped` (sorted by date), with the oldest Pending order in
 * the last place when none made the cut: a Combine suggestion needs one.
 */
function oldestWithPending(ungrouped: Candidate[], pending: Candidate[]): Candidate[] {
  const oldest = ungrouped.slice(0, COMBINE_MAX_ORDERS);
  const firstPending = pending[0];
  if (!firstPending || oldest.some((c) => c.status === "PENDING")) return oldest;
  return [...oldest.slice(0, COMBINE_MAX_ORDERS - 1), firstPending];
}

const byDate = (a: Candidate, b: Candidate) =>
  a.orderedAt.getTime() - b.orderedAt.getTime() || a.id.localeCompare(b.id);

const oldest = (s: CombineSuggestion) => Math.min(...s.orders.map((o) => o.orderedAt.getTime()));
