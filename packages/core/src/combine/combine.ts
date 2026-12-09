import {
  COMBINE_MAX_ORDERS,
  type CombinedOrderView,
  type CombineOrdersInput,
} from "@woolrus/contracts";
import type { Db, DbTx, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { dropRateSetsOf } from "../carriers/rate-sets";
import { AppError, forbidden, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { orderFlow } from "../workflow/flow";
import { lockOrders } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { earliestStage, resetBoxChecks, resetLineQa, stageOrder } from "./stages";
import { getCombinedOrder } from "./view";

// Combining orders (SPEC-combined-orders "Combining"). An Admin's choice, never automatic: the
// orders must go to the same address (address key), in one non-freight zone, with no live label.
// Orders form a new group (#262) or join a live one (#263, the suggestions' "Add to #lead"), at any
// stage before a label: the group then goes back to its members' earliest stage (#269).

/** Statuses an order can be combined in: active and not held. */
const combinable: readonly WorkflowStatus[] = ["PENDING", "PICKING", "PACKING", "QA", "READY"];

const invalid = () =>
  new AppError("BAD_REQUEST", "errors.validation", { orders: "errors.field.invalid" });
const stale = () => new AppError("CONFLICT", "errors.workflow.stale");

export async function combineOrders(
  db: Db,
  actor: Actor,
  { orders, group: target, reason }: CombineOrdersInput,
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
  const joining = orders.map((o) => o.id);
  if (new Set(joining).size !== joining.length) throw invalid();
  if (joining.length < (target ? 1 : 2)) throw invalid();

  const groupId = await db.$transaction(async (tx) => {
    // The group's members as they were before locking; checked again once the group row is held.
    const before = target
      ? await tx.order.findMany({ where: { groupId: target.id }, select: { id: true } })
      : [];
    const ids = [...joining, ...before.map((m) => m.id).filter((id) => !joining.includes(id))];
    if (ids.length > COMBINE_MAX_ORDERS) throw new AppError("CONFLICT", "errors.combine.tooMany");

    // In id order, so two combines over the same orders can't deadlock; then the group row.
    const locked = await lockOrders(tx, ids);
    if (locked.length !== ids.length) throw notFound();
    const expected = new Map(orders.map((o) => [o.id, o.expectedVersion]));
    if (locked.some((o) => expected.has(o.id) && o.version !== expected.get(o.id))) throw stale();
    const group = target ? await lockGroup(tx, target.id) : null;
    if (target && group) {
      if (group.dissolvedAt !== null || group.version !== target.expectedVersion) throw stale();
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
    const all = ids.map((id) => rows.find((r) => r.id === id) ?? missing());
    const members = all.filter((m) => !joining.includes(m.id));
    // A member joined or left between the read and the lock: the screen is out of date.
    if (group && members.some((m) => m.groupId !== group.id)) throw stale();

    const blocked = all.find(
      (m) => !combinable.includes(m.status) || (joining.includes(m.id) && m.groupId !== null),
    );
    if (blocked) {
      throw new AppError("CONFLICT", "errors.combine.notCombinable", undefined, {
        params: { number: blocked.number },
      });
    }
    // No street, no key: nothing is known to match.
    const keys = new Set(all.map((m) => m.addressKey));
    if (keys.size !== 1 || keys.has(null)) {
      throw new AppError("CONFLICT", "errors.combine.addressMismatch");
    }
    if (new Set(all.map((m) => m.zoneId)).size !== 1) {
      throw new AppError("CONFLICT", "errors.combine.zoneMismatch");
    }
    // Freight booking, pallets and paperwork stay one order each (SPEC-combined-orders "Out").
    if (all[0]?.zone.shippingMode === "FREIGHT") {
      throw new AppError("CONFLICT", "errors.combine.freightZone");
    }
    const labelled = await tx.package.findFirst({
      where: {
        orderId: { in: ids },
        labelLinks: { some: { live: true } },
      },
      select: { order: { select: { number: true } } },
    });
    if (labelled) {
      throw new AppError("CONFLICT", "errors.combine.labelBought", undefined, {
        params: { number: labelled.order.number },
      });
    }

    // The lead is the earliest order (ties by id, so it's stable); an existing group keeps its lead.
    const sorted = all.toSorted(
      (a, b) => a.orderedAt.getTime() - b.orderedAt.getTime() || a.id.localeCompare(b.id),
    );
    const leadId = group?.leadOrderId ?? (sorted[0] ?? missing()).id;
    const saved = group
      ? await tx.orderGroup.update({ where: { id: group.id }, data: { version: { increment: 1 } } })
      : await tx.orderGroup.create({ data: { leadOrderId: leadId, createdById, createdAt: now } });
    await movePackagesToLead(
      tx,
      leadId,
      sorted.filter((m) => m.id !== leadId && !members.includes(m)).map((m) => m.id),
    );

    // Every member goes to the earliest stage of any (step 3). Picks and packed units stay; the
    // shared boxes' QA, box confirmation and rates don't, since the boxes now serve more orders.
    const flow = await orderFlow(tx, leadId);
    const stage = earliestStage(
      flow,
      all.map((m) => m.status),
    );
    await resetBoxChecks(tx, leadId);
    const beforeQa = stageOrder(flow).indexOf(stage) < stageOrder(flow).indexOf("QA");

    const joined = sorted.filter((m) => joining.includes(m.id));
    for (const member of sorted) {
      const isNew = joining.includes(member.id);
      const moves = member.status !== stage;
      const updated = await tx.order.update({
        where: { id: member.id },
        // Claims go: the group is worked as one unit from here (SPEC-combined-orders step 3).
        data: {
          groupId: saved.id,
          claimedById: null,
          claimedAt: null,
          version: { increment: 1 },
          ...(moves ? { status: stage, statusChangedAt: now } : {}),
        },
      });
      if (moves) {
        if (beforeQa) await resetLineQa(tx, member.id);
        await tx.orderStageEvent.create({
          data: {
            orderId: member.id,
            fromStatus: member.status,
            toStatus: stage,
            actorId: actor.userId,
            stationId: actor.stationId,
            reason: reasonText,
            at: now,
          },
        });
      }
      // A member names the orders that joined it; a joining order, every other one.
      const others = isNew ? sorted.filter((m) => m.id !== member.id) : joined;
      await recordAudit(tx, actor, {
        entityType: "Order",
        entityId: member.id,
        orderId: member.id,
        action: "order.combine",
        before: { groupId: member.groupId, status: member.status, version: member.version },
        after: {
          groupId: saved.id,
          status: updated.status,
          leadOrderId: leadId,
          combinedWith: others.map((m) => m.number),
          reason: reasonText,
          version: updated.version,
        },
        at: now,
      });
      await notifyOrderChanged(tx, { id: member.id, status: updated.status });
    }
    return saved.id;
  });
  return getCombinedOrder(db, actor, { groupId }, { history: false });
}

/** The group row, held with `FOR UPDATE` until the transaction ends; missing is not found. */
async function lockGroup(tx: DbTx, groupId: string) {
  const [row] = await tx.$queryRaw<
    { id: string; leadOrderId: string; version: number; dissolvedAt: Date | null }[]
  >`SELECT id, lead_order_id AS "leadOrderId", version, dissolved_at AS "dissolvedAt"
    FROM order_groups WHERE id = ${groupId}::uuid FOR UPDATE`;
  if (!row) throw notFound();
  return row;
}

function missing(): never {
  throw notFound();
}

/**
 * The lead owns every package of the group: a member's packages move to it, numbered after the
 * lead's own (discarded ones included, since numbers aren't reused). Their rates no longer hold.
 */
export async function movePackagesToLead(
  tx: DbTx,
  leadId: string,
  memberIds: string[],
): Promise<void> {
  const moving = await tx.package.findMany({
    where: { orderId: { in: memberIds } },
    orderBy: [{ order: { orderedAt: "asc" } }, { number: "asc" }],
    select: { id: true, ratesStatus: true },
  });
  if (moving.length === 0) return;
  // The member's rate sets are keyed by its box numbers and hold the moving boxes: they go.
  await dropRateSetsOf(
    tx,
    moving.map((p) => p.id),
  );
  // Their (dead) labels follow them: a label's order is its packages' order.
  await tx.shippingLabel.updateMany({
    where: { packages: { some: { packageId: { in: moving.map((p) => p.id) } } } },
    data: { orderId: leadId },
  });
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
