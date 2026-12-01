import {
  COMBINE_MAX_ORDERS,
  type CombinedOrderView,
  type CombineOrdersInput,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, forbidden, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { liveLabelStatuses } from "../workflow/gates";
import { lockOrders } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { getCombinedOrder } from "./queries";

// Combining orders (SPEC-combined-orders "Combining"). An Admin's choice, never automatic: the
// orders must go to the same address (address key), in one non-freight zone, with no live label.
// This first slice (#262) combines Pending orders into a new group; adding to a group and combining
// orders further along come with #269.

const invalid = () =>
  new AppError("BAD_REQUEST", "errors.validation", { orders: "errors.field.invalid" });

export async function combineOrders(
  db: Db,
  actor: Actor,
  { orders, reason }: CombineOrdersInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<CombinedOrderView> {
  assertCan(actor, "order.combine");
  const createdById = actor.userId;
  // The group names who formed it; only a person combines.
  if (createdById === null) throw forbidden();
  const reasonText = reason.trim();
  if (!reasonText) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  const ids = orders.map((o) => o.id);
  if (ids.length < 2 || new Set(ids).size !== ids.length) throw invalid();
  if (ids.length > COMBINE_MAX_ORDERS) throw new AppError("CONFLICT", "errors.combine.tooMany");

  const groupId = await db.$transaction(async (tx) => {
    // In id order, so two combines over the same orders can't deadlock.
    const locked = await lockOrders(tx, ids);
    if (locked.length !== ids.length) throw notFound();
    const expected = new Map(orders.map((o) => [o.id, o.expectedVersion]));
    if (locked.some((o) => o.version !== expected.get(o.id))) {
      throw new AppError("CONFLICT", "errors.workflow.stale");
    }

    const rows = await tx.order.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        number: true,
        status: true,
        groupId: true,
        addressKey: true,
        zoneId: true,
        orderedAt: true,
        version: true,
        zone: { select: { shippingMode: true } },
      },
    });
    // Checked in the order the caller listed them, so the error names the first one.
    const members = ids.map((id) => rows.find((r) => r.id === id) ?? missing());

    const blocked = members.find((m) => m.status !== "PENDING" || m.groupId !== null);
    if (blocked) {
      throw new AppError("CONFLICT", "errors.combine.notCombinable", undefined, {
        params: { number: blocked.number },
      });
    }
    // No street, no key: nothing is known to match.
    const keys = new Set(members.map((m) => m.addressKey));
    if (keys.size !== 1 || keys.has(null)) {
      throw new AppError("CONFLICT", "errors.combine.addressMismatch");
    }
    if (new Set(members.map((m) => m.zoneId)).size !== 1) {
      throw new AppError("CONFLICT", "errors.combine.zoneMismatch");
    }
    // Freight booking, pallets and paperwork stay one order each (SPEC-combined-orders "Out").
    if (members[0]?.zone.shippingMode === "FREIGHT") {
      throw new AppError("CONFLICT", "errors.combine.freightZone");
    }
    const labelled = await tx.package.findFirst({
      where: {
        orderId: { in: ids },
        labels: { some: { status: { in: [...liveLabelStatuses] } } },
      },
      select: { order: { select: { number: true } } },
    });
    if (labelled) {
      throw new AppError("CONFLICT", "errors.combine.labelBought", undefined, {
        params: { number: labelled.order.number },
      });
    }

    // The lead is the earliest order (ties by id, so it's stable).
    const sorted = members.toSorted(
      (a, b) => a.orderedAt.getTime() - b.orderedAt.getTime() || a.id.localeCompare(b.id),
    );
    const lead = sorted[0] ?? missing();
    const group = await tx.orderGroup.create({
      data: { leadOrderId: lead.id, createdById, createdAt: now },
    });
    await movePackagesToLead(
      tx,
      lead.id,
      sorted.slice(1).map((m) => m.id),
    );

    for (const member of sorted) {
      const updated = await tx.order.update({
        where: { id: member.id },
        // Claims go: the group is worked as one unit from here (SPEC-combined-orders step 3).
        data: { groupId: group.id, claimedById: null, claimedAt: null, version: { increment: 1 } },
      });
      await recordAudit(tx, actor, {
        entityType: "Order",
        entityId: member.id,
        orderId: member.id,
        action: "order.combine",
        before: { groupId: null, version: member.version },
        after: {
          groupId: group.id,
          leadOrderId: lead.id,
          combinedWith: sorted.filter((m) => m.id !== member.id).map((m) => m.number),
          reason: reasonText,
          version: updated.version,
        },
        at: now,
      });
      await notifyOrderChanged(tx, { id: member.id, status: updated.status });
    }
    return group.id;
  });
  return getCombinedOrder(db, actor, { groupId });
}

function missing(): never {
  throw notFound();
}

/**
 * The lead owns every package of the group: a member's packages move to it, numbered after the
 * lead's own (discarded ones included, since numbers aren't reused). Their rates no longer hold.
 */
async function movePackagesToLead(tx: DbTx, leadId: string, memberIds: string[]): Promise<void> {
  const moving = await tx.package.findMany({
    where: { orderId: { in: memberIds } },
    orderBy: [{ order: { orderedAt: "asc" } }, { number: "asc" }],
    select: { id: true, ratesStatus: true },
  });
  if (moving.length === 0) return;
  const top = await tx.package.aggregate({ where: { orderId: leadId }, _max: { number: true } });
  let number = top._max.number ?? 0;
  for (const pkg of moving) {
    number += 1;
    await tx.package.update({
      where: { id: pkg.id },
      data: {
        orderId: leadId,
        number,
        ...(pkg.ratesStatus === "NONE" ? {} : { ratesStatus: "STALE" }),
      },
    });
  }
}
