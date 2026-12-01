import type { CombinedOrderView, CombinedPackage, OrderCombined } from "@woolrus/contracts";
import { type DbTx, Prisma } from "@woolrus/db";
import { notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { displayName, nameFields } from "../workflow/people";

// Reads for combined orders (SPEC-combined-orders "UI"): the marker every order screen shows, and
// the combined order page.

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

const liveLabels = new Set(["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"]);

/** The lead's packages with each line's order and the live (or latest) label. */
async function sharedPackages(db: DbTx, leadId: string): Promise<CombinedPackage[]> {
  const packages = await db.package.findMany({
    where: { orderId: leadId, discardedAt: null },
    orderBy: { number: "asc" },
    include: {
      box: { select: { name: true } },
      items: {
        orderBy: [{ packedAt: "asc" }, { id: "asc" }],
        include: {
          orderItem: { select: { name: true, order: { select: { number: true } } } },
        },
      },
      labels: { orderBy: { createdAt: "desc" } },
    },
  });
  return packages.map((pkg) => {
    const label = pkg.labels.find((l) => liveLabels.has(l.status)) ?? pkg.labels[0];
    return {
      id: pkg.id,
      number: pkg.number,
      boxName: pkg.box?.name ?? null,
      items: pkg.items.map((it) => ({
        orderItemId: it.orderItemId,
        name: it.orderItem.name,
        quantity: it.quantity,
        orderNumber: it.orderItem.order.number,
      })),
      label: label
        ? {
            id: label.id,
            status: label.status,
            carrierCode: label.carrierCode,
            trackingNumber: label.trackingNumber,
          }
        : null,
    };
  });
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
    include: { createdBy: { select: nameFields } },
  });
  if (!group) throw notFound();
  // A dissolved group has no members left: its page lists the orders split out of it.
  const formerIds = group.dissolvedAt
    ? (
        await db.auditEvent.findMany({
          where: {
            action: { in: ["order.split", "order.memberSplit"] },
            before: { path: ["groupId"], equals: groupId },
            orderId: { not: null },
          },
          select: { orderId: true },
        })
      ).flatMap((a) => (a.orderId ? [a.orderId] : []))
    : [];
  const orders = await db.order.findMany({
    where: group.dissolvedAt ? { id: { in: formerIds } } : { groupId },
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
  });

  const members = orders.map((order) => {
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
    packages: await sharedPackages(db, group.leadOrderId),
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
