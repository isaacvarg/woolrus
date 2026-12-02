import type { CombinedOrderView, SplitGroupInput, SplitOrderInput } from "@woolrus/contracts";
import type { Db, DbTx, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { orderFlow } from "../workflow/flow";
import { liveLabelStatuses } from "../workflow/gates";
import { type LockedOrder, type LockedUnit, lockUnit } from "../workflow/lock";
import { stageTarget, type ZoneFlow } from "../workflow/machine";
import { notifyOrderChanged } from "../workflow/notify";
import { movePackagesToLead } from "./combine";
import { pastPacking, resetBoxChecks, resetLineQa, stageOrder } from "./stages";
import { getCombinedOrder } from "./view";

// Splitting orders out of a combined order (SPEC-combined-orders "Splitting"), any time before a
// live label: the leaving orders' units come out of the shared boxes, each carries on alone from
// where its picking stands, and the rest of the group goes back to Packing if its boxes were
// already checked. One member left dissolves the group. Admin only, with a reason, audited.

const stale = () => new AppError("CONFLICT", "errors.workflow.stale");

function reasonOf(reason: string): string {
  const text = reason.trim();
  if (!text) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  return text;
}

/** Splits one order out of its combined order; the screen's `expectedVersion` is the group's. */
export async function splitOrder(
  db: Db,
  actor: Actor,
  { groupId, orderId, reason, expectedVersion }: SplitOrderInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<CombinedOrderView> {
  assertCan(actor, "order.combine");
  const reasonText = reasonOf(reason);
  await db.$transaction(async (tx) => {
    const unit = await lockUnit(tx, orderId);
    if (unit.group?.id !== groupId || unit.group.version !== expectedVersion) throw stale();
    await splitMembers(tx, actor, unit, [orderId], reasonText, now);
  });
  return getCombinedOrder(db, actor, { groupId }, { history: false });
}

/** Splits every order out: the combined order dissolves. */
export async function splitGroup(
  db: Db,
  actor: Actor,
  { groupId, reason, expectedVersion }: SplitGroupInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<CombinedOrderView> {
  assertCan(actor, "order.combine");
  const reasonText = reasonOf(reason);
  await db.$transaction(async (tx) => {
    const group = await tx.orderGroup.findUnique({
      where: { id: groupId },
      select: { leadOrderId: true, dissolvedAt: true },
    });
    if (!group) throw notFound();
    if (group.dissolvedAt !== null) throw stale();
    const unit = await lockUnit(tx, group.leadOrderId);
    if (unit.group?.id !== groupId || unit.group.version !== expectedVersion) throw stale();
    await splitMembers(
      tx,
      actor,
      unit,
      unit.members.map((m) => m.id),
      reasonText,
      now,
    );
  });
  return getCombinedOrder(db, actor, { groupId }, { history: false });
}

/**
 * Splits `orderId` out of its combined order inside the caller's transaction, checking the order's
 * own version: cancelling a grouped order splits it first (SPEC-combined-orders "Cancel"). The
 * caller has checked the permission to cancel; splitting needs `order.combine` as well.
 */
export async function splitForCancel(
  tx: DbTx,
  actor: Actor,
  {
    orderId,
    expectedVersion,
    reason,
  }: { orderId: string; expectedVersion: number; reason: string },
  { now = new Date() }: { now?: Date } = {},
): Promise<number> {
  assertCan(actor, "order.combine");
  const unit = await lockUnit(tx, orderId);
  if (unit.order.version !== expectedVersion) throw stale();
  if (unit.group) await splitMembers(tx, actor, unit, [orderId], reasonOf(reason), now);
  const after = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { version: true },
  });
  return after.version;
}

type Member = LockedOrder & { number: string };

async function splitMembers(
  tx: DbTx,
  actor: Actor,
  unit: LockedUnit,
  leavingIds: readonly string[],
  reasonText: string,
  now: Date,
): Promise<void> {
  const group = unit.group;
  if (!group) throw stale();
  const numbers = new Map(
    (
      await tx.order.findMany({
        where: { id: { in: unit.members.map((m) => m.id) } },
        select: { id: true, number: true },
      })
    ).map((o) => [o.id, o.number]),
  );
  const members: Member[] = unit.members.map((m) => ({ ...m, number: numbers.get(m.id) ?? "" }));
  const leaving = members.filter((m) => leavingIds.includes(m.id));
  // A split that leaves one order alone dissolves the group, so that one leaves too.
  const staying = members.filter((m) => !leavingIds.includes(m.id));
  const dissolves = staying.length < 2;

  // The label is bought for the group's boxes: void it first (SPEC-combined-orders "Out").
  const labelled = await tx.shippingLabel.count({
    where: { status: { in: [...liveLabelStatuses] }, package: { orderId: group.leadOrderId } },
  });
  if (labelled > 0) {
    throw new AppError("CONFLICT", "errors.combine.labelBought", undefined, {
      params: { number: numbers.get(group.leadOrderId) ?? "" },
    });
  }

  const flow = await orderFlow(tx, group.leadOrderId);
  // The boxes' keeper holds on to its own units: the lead, the next-earliest order when the lead
  // leaves, or the old lead when every order leaves.
  const keeper = staying[0]?.id ?? group.leadOrderId;
  await removeFromBoxes(
    tx,
    group.leadOrderId,
    leaving.filter((m) => m.id !== keeper),
    now,
  );

  // Splitting the lead hands lead and boxes to the next-earliest member (members are lead first,
  // then by order date). With nobody staying, the boxes stay with the old lead.
  let leadId = group.leadOrderId;
  const nextLead = staying[0];
  if (leavingIds.includes(leadId) && nextLead) {
    await movePackagesToLead(tx, nextLead.id, [leadId]);
    leadId = nextLead.id;
  }

  // The rest of the group: back to Packing if its boxes were checked, since their contents changed.
  const stayingStatus = (m: Member) => {
    const working = m.status === "ON_HOLD" ? m.heldFromStatus : m.status;
    return working && pastPacking(flow, working) ? "PACKING" : working;
  };
  const changedBoxes = staying.some((m) => stayingStatus(m) !== (m.heldFromStatus ?? m.status));
  if (changedBoxes) await resetBoxChecks(tx, leadId);

  const leavingNumbers = leaving.map((m) => m.number);
  for (const member of members) {
    const isLeaving = leavingIds.includes(member.id);
    // The last order of a dissolved group carries on alone, where the group was.
    const leaves = isLeaving || dissolves;
    const working = isLeaving ? await leavingStage(tx, member.id, flow) : stayingStatus(member);
    const held = member.status === "ON_HOLD";
    // A held group stays held: each order resumes to the stage it lands on.
    const status = held ? "ON_HOLD" : (working ?? member.status);
    const heldFromStatus = held ? working : null;
    const moves = status !== member.status || heldFromStatus !== member.heldFromStatus;
    const keepsClaim = !isLeaving && !moves;

    const updated = await tx.order.update({
      where: { id: member.id },
      data: {
        ...(leaves ? { groupId: null } : {}),
        status,
        heldFromStatus,
        version: { increment: 1 },
        ...(status !== member.status ? { statusChangedAt: now } : {}),
        ...(keepsClaim ? {} : { claimedById: null, claimedAt: null }),
      },
    });
    if (moves && working && stageOrder(flow).indexOf(working) < stageOrder(flow).indexOf("QA")) {
      await resetLineQa(tx, member.id);
    }
    if (status !== member.status) {
      await tx.orderStageEvent.create({
        data: {
          orderId: member.id,
          fromStatus: member.status,
          toStatus: status,
          actorId: actor.userId,
          stationId: actor.stationId,
          reason: reasonText,
          at: now,
        },
      });
    }
    const others = isLeaving
      ? members.filter((m) => m.id !== member.id).map((m) => m.number)
      : leavingNumbers;
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: member.id,
      orderId: member.id,
      // The leaving order says what it left; the others, who left them.
      action: isLeaving ? "order.split" : "order.memberSplit",
      before: {
        groupId: group.id,
        status: member.status,
        heldFromStatus: member.heldFromStatus,
        version: member.version,
      },
      after: {
        groupId: leaves ? null : group.id,
        leadOrderId: leadId,
        splitFrom: others,
        status,
        heldFromStatus,
        reason: reasonText,
        version: updated.version,
      },
      at: now,
    });
    await notifyOrderChanged(tx, { id: member.id, status });
  }

  await tx.orderGroup.update({
    where: { id: group.id },
    data: {
      leadOrderId: leadId,
      version: { increment: 1 },
      // Its page lists them once no order points at it.
      formerMemberIds: {
        push: members.filter((m) => dissolves || leavingIds.includes(m.id)).map((m) => m.id),
      },
      // Kept, so the history can link to it; no order points at it any more.
      ...(dissolves ? { dissolvedAt: now } : {}),
    },
  });
}

/**
 * Takes the leaving orders' units out of the lead's boxes, lots with them. A changed box is to be
 * re-weighed and confirmed again and its rates no longer hold; an emptied box goes (discarded
 * instead when it has labels, which are never deleted).
 */
async function removeFromBoxes(
  tx: DbTx,
  leadId: string,
  leaving: readonly Member[],
  now: Date,
): Promise<void> {
  const leavingIds = leaving.map((m) => m.id);
  const changed = await tx.package.findMany({
    where: {
      orderId: leadId,
      discardedAt: null,
      items: { some: { orderItem: { orderId: { in: leavingIds } } } },
    },
    select: { id: true, ratesStatus: true },
  });
  if (changed.length === 0) return;
  const ids = changed.map((p) => p.id);
  await tx.packageItem.deleteMany({
    where: { packageId: { in: ids }, orderItem: { orderId: { in: leavingIds } } },
  });
  for (const pkg of changed) {
    await tx.package.update({
      where: { id: pkg.id },
      data: {
        weightStale: true,
        boxConfirmedAt: null,
        boxConfirmedById: null,
        ...(pkg.ratesStatus === "NONE" ? {} : { ratesStatus: "STALE" }),
      },
    });
  }
  const emptied = await tx.package.findMany({
    where: { id: { in: ids }, items: { none: {} } },
    select: { id: true, _count: { select: { labels: true } } },
  });
  const withLabels = emptied.filter((p) => p._count.labels > 0).map((p) => p.id);
  const bare = emptied.filter((p) => p._count.labels === 0).map((p) => p.id);
  if (withLabels.length > 0) {
    await tx.package.updateMany({ where: { id: { in: withLabels } }, data: { discardedAt: now } });
  }
  if (bare.length > 0) await tx.package.deleteMany({ where: { id: { in: bare } } });
}

/**
 * Where an order leaving a group lands, by its picking: Pending when nothing was picked, Picking
 * when some was, and the stage after picking when every line is.
 */
async function leavingStage(tx: DbTx, orderId: string, flow: ZoneFlow): Promise<WorkflowStatus> {
  const lines = await tx.orderItem.findMany({
    where: { orderId },
    select: {
      quantity: true,
      pickStatus: true,
      pickedQuantity: true,
      product: { select: { physical: true } },
      voids: { where: { undoneAt: null }, select: { quantity: true } },
    },
  });
  // Lines the floor handles: physical (a line whose product is gone counts), with units left.
  const work = lines
    .map((l) => ({
      ...l,
      active: Math.max(l.quantity - l.voids.reduce((s, v) => s + v.quantity, 0), 0),
    }))
    .filter((l) => (l.product?.physical ?? true) && l.active > 0);
  if (
    work.length === 0 ||
    work.every((l) => l.pickedQuantity === 0 && l.pickStatus === "PENDING")
  ) {
    return "PENDING";
  }
  const done = work.every(
    (l) =>
      (l.pickStatus === "PICKED" || l.pickStatus === "SUBSTITUTED") &&
      l.pickedQuantity === l.active,
  );
  return done ? stageTarget(flow, "completePicking") : "PICKING";
}
