import type { OrderCombined } from "@woolrus/contracts";
import { type DbTx, Prisma } from "@woolrus/db";

// Reads for combined orders (SPEC-combined-orders "UI"): the marker every order screen shows, and
// the units of work every stage reads. Imported by workflow, picking, packing, QA and shipping, so it
// imports nothing of theirs; the combined order page is in `view.ts`.

/**
 * A queue's sort keys for a unit of work, over `orders o LEFT JOIN order_groups g ON g.id =
 * o.group_id`: a combined order ranks by its highest priority and its earliest order
 * (SPEC-combined-orders "Queues and lists").
 */
export const unitPriority = Prisma.sql`(CASE WHEN g.id IS NULL THEN o.priority
  ELSE (SELECT MAX(m.priority) FROM orders m WHERE m.group_id = g.id) END)`;
export const unitOrderedAt = Prisma.sql`(CASE WHEN g.id IS NULL THEN o.ordered_at
  ELSE (SELECT MIN(m.ordered_at) FROM orders m WHERE m.group_id = g.id) END)`;

/**
 * The live combined order each of `orderIds` is in; orders in none are absent. Members are listed
 * lead first, then by order date, as everywhere a group's numbers show.
 */
export async function combinedRefs(
  db: DbTx,
  orderIds: readonly string[],
): Promise<Map<string, NonNullable<OrderCombined>>> {
  if (orderIds.length === 0) return new Map();
  const rows = await db.$queryRaw<
    { id: string; groupId: string; leadOrderId: string; numbers: string[] }[]
  >`
    SELECT o.id, g.id AS "groupId", g.lead_order_id AS "leadOrderId",
      array_agg(m.number ORDER BY m.id = g.lead_order_id DESC, m.ordered_at, m.id) AS numbers
    FROM orders o
    JOIN order_groups g ON g.id = o.group_id
    JOIN orders m ON m.group_id = g.id
    WHERE o.id = ANY(${[...orderIds]}::uuid[])
    GROUP BY o.id, g.id`;
  return new Map(rows.map(({ id, ...ref }) => [id, ref]));
}

/**
 * The orders one unit of work spans (SPEC-combined-orders "Group-aware workflow"): `orderId` alone,
 * or every member of its live combined order, the lead first, then by order date. `leadId` owns the
 * unit's packages and labels. An unlocked read: writers lock with `lockUnit`.
 */
export async function unitOrders(
  db: DbTx,
  orderId: string,
): Promise<{ leadId: string; orderIds: string[]; groupId: string | null }> {
  const rows = await db.$queryRaw<
    { id: string; groupId: string | null; leadOrderId: string | null }[]
  >`
    SELECT m.id, g.id AS "groupId", g.lead_order_id AS "leadOrderId"
    FROM orders o
    LEFT JOIN order_groups g ON g.id = o.group_id
    JOIN orders m ON m.id = o.id OR (g.id IS NOT NULL AND m.group_id = g.id)
    WHERE o.id = ${orderId}::uuid
    ORDER BY m.id = g.lead_order_id DESC, m.ordered_at, m.id`;
  const first = rows[0];
  if (!first?.groupId || !first.leadOrderId)
    return { leadId: orderId, orderIds: [orderId], groupId: null };
  return { leadId: first.leadOrderId, orderIds: rows.map((r) => r.id), groupId: first.groupId };
}

/**
 * The order that owns each order's packages and labels: the lead of its live combined order, or the
 * order itself. Orders that don't exist are absent.
 */
export async function packageOwners(
  db: DbTx,
  orderIds: readonly string[],
): Promise<Map<string, string>> {
  if (orderIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ id: string; ownerId: string }[]>`
    SELECT o.id, COALESCE(g.lead_order_id, o.id) AS "ownerId"
    FROM orders o LEFT JOIN order_groups g ON g.id = o.group_id
    WHERE o.id = ANY(${[...orderIds]}::uuid[])`;
  return new Map(rows.map((r) => [r.id, r.ownerId]));
}

/** `packageOwners` for one order: the order itself when it's alone or unknown. */
export async function packageOwner(db: DbTx, orderId: string): Promise<string> {
  return (await packageOwners(db, [orderId])).get(orderId) ?? orderId;
}
