import type { CombinedOrderView, OrderCombined } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { displayName, nameFields } from "../workflow/people";

// Reads for combined orders (SPEC-combined-orders "UI"): the marker every order screen shows, and
// the combined order page.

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

/** The combined order page: the group and its members with their items. */
export async function getCombinedOrder(
  db: DbTx,
  actor: Actor,
  { groupId }: { groupId: string },
): Promise<CombinedOrderView> {
  assertCan(actor, "order.read");
  const group = await db.orderGroup.findUnique({
    where: { id: groupId },
    include: {
      createdBy: { select: nameFields },
      members: {
        orderBy: [{ orderedAt: "asc" }, { id: "asc" }],
        include: {
          items: {
            orderBy: { createdAt: "asc" },
            include: {
              product: { select: { physical: true } },
              voids: { where: { undoneAt: null }, select: { quantity: true } },
            },
          },
        },
      },
    },
  });
  if (!group) throw notFound();

  const members = group.members.map((order) => {
    const lines = order.items.map((item) => ({
      id: item.id,
      name: item.name,
      sku: item.sku,
      imageUrl: item.imageUrl,
      quantity: item.quantity,
      activeQuantity: Math.max(item.quantity - item.voids.reduce((s, v) => s + v.quantity, 0), 0),
      // A line whose product row is gone counts as physical (SPEC-workflow "Schema additions").
      physical: item.product?.physical ?? true,
    }));
    return {
      id: order.id,
      number: order.number,
      customerName: order.customerName,
      piiRedacted: order.piiRedactedAt !== null,
      status: order.status,
      orderedAt: order.orderedAt,
      itemCount: lines.filter((l) => l.physical).reduce((s, l) => s + l.activeQuantity, 0),
      version: order.version,
      lines,
    };
  });
  return {
    id: group.id,
    leadOrderId: group.leadOrderId,
    createdAt: group.createdAt,
    createdBy: { name: displayName(group.createdBy) },
    dissolvedAt: group.dissolvedAt,
    version: group.version,
    // The lead first: it owns the shared packages and its ship-to serves the group.
    members: members.toSorted(
      (a, b) => Number(b.id === group.leadOrderId) - Number(a.id === group.leadOrderId),
    ),
  };
}
