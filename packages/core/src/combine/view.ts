import type { CombinedOrderView, CombinedPackage, OrderAction } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { allowedActions } from "../workflow/actions";
import { liveLabelStatuses } from "../workflow/gates";
import { displayName, nameFields } from "../workflow/people";
import { combinedHistory } from "./history";

// The combined order page (SPEC-combined-orders "UI"). Kept out of `queries.ts`, which every stage
// imports, because it reads the workflow and the activity feed.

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
    const label = pkg.labels.find((l) => liveLabelStatuses.includes(l.status)) ?? pkg.labels[0];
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

/** Group actions on the combined order page: the lead stands for the group (holding any member holds it). */
const groupActions: readonly OrderAction[] = ["hold", "resume"];

/**
 * The combined order page: the group and its members with their items, open issues and Woo push,
 * and (unless `history` is false, as for the combine and split results) their merged history.
 */
export async function getCombinedOrder(
  db: DbTx,
  actor: Actor,
  { groupId }: { groupId: string },
  { history = true }: { history?: boolean } = {},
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
      zone: { select: { stageOrder: true, shippingMode: true } },
      items: {
        orderBy: { createdAt: "asc" },
        include: {
          product: { select: { physical: true } },
          voids: { where: { undoneAt: null }, select: { quantity: true } },
        },
      },
    },
  });
  const openIssues = await db.qualityIssue.findMany({
    where: { orderId: { in: orders.map((o) => o.id) }, status: "OPEN" },
    select: { orderId: true, severity: true },
  });

  const members = orders.map((order) => {
    const issues = openIssues.filter((i) => i.orderId === order.id);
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
      issues: {
        open: issues.length,
        critical: issues.some((i) => i.severity === "CRITICAL"),
      },
      wooPush: {
        status: order.wooPushStatus,
        attempts: order.wooPushAttempts,
        error: order.wooPushError,
        pushedAt: order.wooPushedAt,
      },
    };
  });
  // The lead first: it owns the shared packages and its ship-to serves the group.
  const sorted = members.toSorted(
    (a, b) => Number(b.id === group.leadOrderId) - Number(a.id === group.leadOrderId),
  );
  // Every member shares the lead's status while the group is live; a dissolved group's lead is
  // just the order that led it last.
  const lead = orders.find((o) => o.id === group.leadOrderId) ?? (await leadRow(db, group));
  return {
    id: group.id,
    leadOrderId: group.leadOrderId,
    packages: await sharedPackages(db, group.leadOrderId),
    createdAt: group.createdAt,
    createdBy: { name: displayName(group.createdBy) },
    dissolvedAt: group.dissolvedAt,
    version: group.version,
    members: sorted,
    status: lead.status,
    heldFromStatus: lead.heldFromStatus,
    holdReason: lead.holdReason,
    // Hold and resume need no claim, so the claim holder doesn't change what's offered here.
    allowedActions:
      group.dissolvedAt === null
        ? allowedActions(actor, {
            status: lead.status,
            heldFromStatus: lead.heldFromStatus,
            liveClaimHolderId: null,
            flow: lead.zone,
            combined: true,
          }).filter((a) => groupActions.includes(a))
        : [],
    ...(history && { history: await combinedHistory(db, actor, sorted) }),
  };
}

/** A dissolved group's last lead, when it wasn't among the orders split out (it always is). */
function leadRow(db: DbTx, group: { leadOrderId: string }) {
  return db.order.findUniqueOrThrow({
    where: { id: group.leadOrderId },
    select: {
      status: true,
      heldFromStatus: true,
      holdReason: true,
      zone: { select: { stageOrder: true, shippingMode: true } },
    },
  });
}
