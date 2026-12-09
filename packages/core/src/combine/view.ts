import type { CombinedOrderView, CombinedPackage, OrderAction } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { notFound } from "../errors";
import { insertLineFields, insertLineInclude } from "../inserts/lines";
import { activeKitMatcher, kitLineFields, kitLineInclude } from "../kits/lines";
import { type Actor, assertCan } from "../permissions";
import { allowedActions } from "../workflow/actions";
import { isFloorLine, isPhysicalLine } from "../workflow/floor-lines";
import { displayName, nameFields } from "../workflow/people";
import { combinedHistory } from "./history";

// The combined order page (SPEC-combined-orders "UI"). Kept out of `queries.ts`, which every stage
// imports, because it reads the workflow and the activity feed.

/** The lead's packages with each line's order and the live (or latest) label covering the box. */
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
      labelLinks: {
        orderBy: { label: { createdAt: "desc" } },
        include: { label: { select: { id: true, status: true, carrierCode: true } } },
      },
    },
  });
  return packages.map((pkg) => {
    const link = pkg.labelLinks.find((l) => l.live) ?? pkg.labelLinks[0];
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
      label: link
        ? {
            id: link.label.id,
            status: link.label.status,
            carrierCode: link.label.carrierCode,
            trackingNumber: link.trackingNumber,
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
  const orders = await db.order.findMany({
    where: group.dissolvedAt ? { id: { in: group.formerMemberIds } } : { groupId },
    orderBy: [{ orderedAt: "asc" }, { id: "asc" }],
    include: {
      zone: { select: { stageOrder: true, shippingMode: true } },
      items: {
        orderBy: { createdAt: "asc" },
        include: {
          product: { select: { physical: true } },
          voids: { where: { undoneAt: null }, select: { quantity: true } },
          ...kitLineInclude,
          ...insertLineInclude,
        },
      },
    },
  });
  const openIssues = await db.qualityIssue.findMany({
    where: { orderId: { in: orders.map((o) => o.id) }, status: "OPEN" },
    select: { orderId: true, severity: true },
  });

  const kitNow = await activeKitMatcher(
    db,
    orders.flatMap((o) => o.items),
  );
  const members = orders.map((order) => {
    const issues = openIssues.filter((i) => i.orderId === order.id);
    const lines = order.items.map((item) => ({
      id: item.id,
      name: item.name,
      sku: item.sku,
      imageUrl: item.imageUrl,
      quantity: item.quantity,
      activeQuantity: Math.max(item.quantity - item.voids.reduce((s, v) => s + v.quantity, 0), 0),
      physical: isPhysicalLine(item),
      floor: isFloorLine(item),
      ...kitLineFields(item, kitNow),
      ...insertLineFields(item),
    }));
    return {
      id: order.id,
      number: order.number,
      customerName: order.customerName,
      piiRedacted: order.piiRedactedAt !== null,
      status: order.status,
      orderedAt: order.orderedAt,
      itemCount: lines.filter((l) => l.floor).reduce((s, l) => s + l.activeQuantity, 0),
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
