import type { PackApprovalInput } from "@woolrus/contracts";
import type { Db, DbTx, Order, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { requestRateFetch } from "../carriers/rates";
import { splitForCancel } from "../combine/split";
import { AppError, forbidden } from "../errors";
import { followFreightOrder } from "../freight/booking";
import {
  assertApprovalCovers,
  recordPackApproval,
  type VerifiedApproval,
  verifyPackApproval,
} from "../packing/approval";
import { clearTrips, saveTrips } from "../packing/trips";
import { type Actor, assertCan } from "../permissions";
import { hasZoneAccess } from "../zones/access";
import { claimExpiryMinutes, holdsClaim, isClaimLive } from "./claims";
import { isFreight, orderFlow } from "./flow";
import { evaluateGate, type GateSnapshot, loadGateSnapshot } from "./gates";
import { lockUnit } from "./lock";
import {
  ruleFor,
  type StageCompletion,
  stageTarget,
  type TransitionKind,
  transitionFor,
} from "./machine";
import { notifyOrderChanged } from "./notify";
import { holderName } from "./people";

// The only code that writes Order.status (SPEC-workflow "Transition service"). Stage modules call
// `transition` with their own tx so their writes and the move commit or roll back together.

export type TransitionInput = {
  orderId: string;
  expectedVersion: number;
  to: WorkflowStatus;
  kind: TransitionKind;
  reason?: string;
  /** Lets blocking packing check trips through the packed gate (SPEC-packing A1); verified first. */
  approval?: VerifiedApproval;
  /**
   * A combined order's screen checks the group's version instead of the order's
   * (SPEC-combined-orders). Without it, the order's own version is checked, as for any order.
   */
  expectedGroupVersion?: number;
};

export type TransitionOptions = {
  now?: Date;
  /**
   * A move that needs the actor's claim accepts one past its expiry, as long as it's still theirs.
   * For the label job's final move, since the claim was refreshed when the purchase began.
   */
  ignoreClaimExpiry?: boolean;
};

const activeStatuses: readonly WorkflowStatus[] = ["PENDING", "PICKING", "PACKING", "QA", "READY"];

export async function transition(
  tx: DbTx,
  actor: Actor,
  { orderId, expectedVersion, expectedGroupVersion, to, kind, reason, approval }: TransitionInput,
  { now = new Date(), ignoreClaimExpiry = false }: TransitionOptions = {},
): Promise<Order> {
  const reasonText = reason?.trim() || null;

  // Permission first: it depends only on the kind, so a forbidden caller learns nothing about the order.
  const rule = ruleFor(kind);
  assertCan(actor, rule.permission);
  if (rule.reasonRequired && !reasonText) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }

  // Settings before the order lock, as in claims.ts: the same lock order everywhere, or a claim and
  // a transition racing on one order can deadlock.
  const expiryMinutes = await claimExpiryMinutes(tx);
  // An order in a combined order moves with its group (SPEC-combined-orders "Group-aware workflow"):
  // every member is locked, and the checks below run once, on the order asked for.
  const { order, members, group } = await lockUnit(tx, orderId);
  const stale =
    expectedGroupVersion !== undefined
      ? group === null || group.version !== expectedGroupVersion
      : order.version !== expectedVersion;
  if (stale) throw new AppError("CONFLICT", "errors.workflow.stale");
  // A member is cancelled alone: `cancel` splits it out first (SPEC-combined-orders "Cancel").
  if (group && kind === "cancel") {
    throw new AppError("CONFLICT", "errors.combine.splitFirst", undefined, {
      params: { number: await orderNumber(tx, orderId) },
    });
  }

  const flow = await orderFlow(tx, orderId);
  const move = transitionFor(order.status, to, kind, flow);
  if (kind === "resume" && to !== order.heldFromStatus) {
    throw new AppError("CONFLICT", "errors.workflow.illegalTransition");
  }

  // Starting stage work in a zone (beginPicking) needs access to it (SPEC-zones "Zone access").
  if (move.claim === "claims" && !(await hasZoneAccess(tx, actor, order.zoneId))) {
    throw forbidden();
  }

  if (move.claim !== "none") {
    // The system actor has no user to hold or take a claim, so claim moves are never its to make.
    if (actor.userId === null) throw new AppError("CONFLICT", "errors.workflow.claimRequired");
    const live =
      ignoreClaimExpiry && move.claim === "holds"
        ? order.claimedById !== null
        : isClaimLive(order, expiryMinutes, now);
    if (move.claim === "holds" && (!live || !holdsClaim(actor, order.claimedById))) {
      throw new AppError("CONFLICT", "errors.workflow.claimRequired");
    }
    // Taking the claim never silently overwrites someone else's live one: that's a takeover.
    if (move.claim === "claims" && live && !holdsClaim(actor, order.claimedById)) {
      throw new AppError("CONFLICT", "errors.workflow.claimedByOther", undefined, {
        params: { name: await holderName(tx, order.claimedById) },
      });
    }
  }

  let snapshot: GateSnapshot | undefined;
  if (move.gate) {
    snapshot = await loadGateSnapshot(tx, orderId);
    if (approval) assertApprovalCovers(snapshot, approval);
    const unmet = evaluateGate(move.gate, snapshot, { approved: approval !== undefined });
    if (unmet.length > 0)
      throw new AppError("CONFLICT", "errors.workflow.gateFailed", undefined, { unmet });
  }

  const claims = move.claim === "claims";
  // The lead owns the unit's packages: trips, box confirmations and rates are on its packages.
  const leadId = group?.leadOrderId ?? orderId;
  const fromPacking =
    order.status === "PACKING" ||
    (order.status === "ON_HOLD" && order.heldFromStatus === "PACKING");

  let result: Order | undefined;
  for (const member of members) {
    const updated = await tx.order.update({
      where: { id: member.id },
      data: {
        status: to,
        statusChangedAt: now,
        version: { increment: 1 },
        claimedById: claims ? actor.userId : null,
        claimedAt: claims ? now : null,
        holdReason: to === "ON_HOLD" ? reasonText : null,
        heldFromStatus:
          to === "ON_HOLD" && activeStatuses.includes(member.status) ? member.status : null,
        completedAt: to === "COMPLETED" ? now : null,
        // Shipping again posts the new tracking numbers to the store (SPEC-shipping A1).
        ...(member.status === "COMPLETED" ? { wooTrackingNoteId: null } : {}),
      },
    });
    if (member.id === orderId) result = updated;

    await tx.orderStageEvent.create({
      data: {
        orderId: member.id,
        fromStatus: member.status,
        toStatus: to,
        actorId: actor.userId,
        stationId: actor.stationId,
        reason: reasonText,
        at: now,
      },
    });
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: member.id,
      orderId: member.id,
      action: `order.${kind}`,
      before: { status: member.status, version: member.version },
      after: {
        status: to,
        version: updated.version,
        ...(reasonText ? { reason: reasonText } : {}),
        ...(group ? { groupId: group.id } : {}),
      },
      at: now,
    });
    // Back to picking, the lines' QA (pick → QA → pack) no longer stands: picks may change.
    if (to === "PENDING" || to === "PICKING") {
      await tx.orderItem.updateMany({
        where: { orderId: member.id, qaVerifiedQuantity: { gt: 0 } },
        data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
      });
    }
  }
  if (!result) throw new AppError("CONFLICT", "errors.workflow.stale");
  if (group) {
    await tx.orderGroup.update({ where: { id: group.id }, data: { version: { increment: 1 } } });
  }

  // SPEC-packing A1: leaving Packing for QA saves the trips as they stand (completePacking and an
  // Admin's forceStatus alike, including from a hold placed in Packing: decision 16, skipping the
  // gate hides nothing); any way back into Packing deletes them, as QA verification is reset.
  // An approval is recorded only for the trips it let through; its id goes on their rows.
  // The stage after Packing: QA, or Ready when QA came first (SPEC-zones).
  if (fromPacking && to === stageTarget(flow, "completePacking")) {
    const approvalId = await recordPackApproval(tx, actor, {
      orderId: leadId,
      approval,
      snapshot,
      now,
    });
    // The gate's own evaluation when it ran (it reads trips only in Packing), so the saved rows
    // are exactly what it passed.
    const evaluated =
      snapshot && order.status === "PACKING"
        ? snapshot.packages.map((p) => ({ packageId: p.id, number: p.number, trips: p.trips }))
        : undefined;
    await saveTrips(tx, leadId, { now, approvalId, evaluated });
  } else if (to === "PACKING") await clearTrips(tx, leadId);
  // A freight order gets its booking on reaching Ready, and loses it with a cancel (SPEC-freight).
  // Freight zones can't hold combined orders, so this is always the order alone.
  if (isFreight(flow)) await followFreightOrder(tx, actor, result, to, kind);
  for (const member of members) await notifyOrderChanged(tx, { id: member.id, status: to });

  // FR-PACK-07: rates for every package, on this transaction so a rolled-back move asks for none.
  // Freight zones quote nothing: their orders are booked outside Woolrus (SPEC-zones).
  if (kind === "completePacking" && !isFreight(flow)) {
    const rateGeneration = await requestRateFetch(tx, leadId);
    return { ...result, rateGeneration };
  }
  return result;
}

async function orderNumber(tx: DbTx, orderId: string): Promise<string> {
  const row = await tx.order.findUnique({ where: { id: orderId }, select: { number: true } });
  return row?.number ?? "";
}

export type StageInput = { orderId: string; expectedVersion: number };

/**
 * A stage completion, to wherever the order's zone flow sends it next (SPEC-zones): completeQa is
 * QA → Packing in a pick → QA → pack zone. `transition` checks the move again under the lock.
 */
export async function completeStage(
  tx: DbTx,
  actor: Actor,
  input: StageInput & { kind: StageCompletion; approval?: VerifiedApproval },
  options?: TransitionOptions,
): Promise<Order> {
  // Permission before reading the order, as in `transition`.
  assertCan(actor, ruleFor(input.kind).permission);
  const to = stageTarget(await orderFlow(tx, input.orderId), input.kind);
  return transition(tx, actor, { ...input, to }, options);
}

const stageMove =
  (kind: TransitionKind, to: WorkflowStatus) =>
  (db: Db, actor: Actor, input: StageInput, options?: TransitionOptions): Promise<Order> =>
    db.$transaction((tx) => transition(tx, actor, { ...input, to, kind }, options));

const completion =
  (kind: StageCompletion) =>
  (db: Db, actor: Actor, input: StageInput, options?: TransitionOptions): Promise<Order> =>
    db.$transaction((tx) => completeStage(tx, actor, { ...input, kind }, options));

/** Pending → Picking; the actor takes the claim. */
export const beginPicking = stageMove("beginPicking", "PICKING");
/** Picking → the next stage (Packing, or QA first); needs the actor's live claim and the **picked** gate. */
export const completePicking = completion("completePicking");
/**
 * Packing → the next stage (QA, or Ready after QA); needs the actor's live claim and the zone's
 * packed gate. An `approval` lets blocking
 * packing check trips through: its credential is checked before the transaction, so a wrong PIN
 * counts even though the move fails (SPEC-packing A1).
 */
export async function completePacking(
  db: Db,
  actor: Actor,
  { approval, ...input }: StageInput & { approval?: PackApprovalInput },
  options: TransitionOptions = {},
): Promise<Order> {
  // Permission before the credential: a caller who can't pack can't probe PINs through this.
  assertCan(actor, ruleFor("completePacking").permission);
  const verified = await verifyPackApproval(db, actor, approval, options.now ?? new Date());
  return db.$transaction((tx) =>
    completeStage(tx, actor, { ...input, kind: "completePacking", approval: verified }, options),
  );
}
/** QA → the next stage (Ready, or Packing when QA comes first); needs the actor's live claim and the zone's QA gate. */
export const completeQa = completion("completeQa");

export type ReasonInput = StageInput & { reason: string };

/** Any active stage → On Hold, with a reason. */
export function hold(
  db: Db,
  actor: Actor,
  input: ReasonInput,
  options?: TransitionOptions,
): Promise<Order> {
  return db.$transaction((tx) =>
    transition(tx, actor, { ...input, to: "ON_HOLD", kind: "hold" }, options),
  );
}

/** On Hold → the stage it was held from. */
export function resume(
  db: Db,
  actor: Actor,
  input: StageInput,
  options?: TransitionOptions,
): Promise<Order> {
  return db.$transaction(async (tx) => {
    const held = await tx.order.findUnique({
      where: { id: input.orderId },
      select: { heldFromStatus: true },
    });
    // Unlocked read: `transition` re-checks it under the row lock. The fallback lets it refuse the move
    // (or report not found) in its usual order.
    const to = held?.heldFromStatus ?? "PENDING";
    return transition(tx, actor, { ...input, to, kind: "resume" }, options);
  });
}

/**
 * Any non-terminal status → Cancelled, with a reason and no live labels. An order in a combined
 * order is split out first, in the same transaction: that needs an Admin and no label on the group
 * (SPEC-combined-orders "Cancel").
 */
export function cancel(
  db: Db,
  actor: Actor,
  input: ReasonInput,
  options?: TransitionOptions,
): Promise<Order> {
  return db.$transaction(async (tx) => {
    assertCan(actor, ruleFor("cancel").permission);
    // Settings before any order lock, as in `transition`.
    await claimExpiryMinutes(tx);
    const ref = await tx.order.findUnique({
      where: { id: input.orderId },
      select: { groupId: true },
    });
    const expectedVersion = ref?.groupId
      ? await splitForCancel(tx, actor, input, options)
      : input.expectedVersion;
    return transition(
      tx,
      actor,
      { ...input, expectedVersion, to: "CANCELLED", kind: "cancel" },
      options,
    );
  });
}

/** Admin override to any other status, with a reason. Skips gates, except reopening a Completed order with live labels. */
export function forceStatus(
  db: Db,
  actor: Actor,
  input: ReasonInput & { to: WorkflowStatus },
  options?: TransitionOptions,
): Promise<Order> {
  return db.$transaction((tx) => transition(tx, actor, { ...input, kind: "forceStatus" }, options));
}

/** Ready → Completed. For `shipping`, inside its own transaction; no claim needed (batches). */
export function ship(
  tx: DbTx,
  actor: Actor,
  input: StageInput,
  options?: TransitionOptions,
): Promise<Order> {
  return transition(tx, actor, { ...input, to: "COMPLETED", kind: "ship" }, options);
}

/** Ready → Packing, with a reason and no live labels. For `shipping`, inside its own transaction. */
export function repack(
  tx: DbTx,
  actor: Actor,
  input: ReasonInput,
  options?: TransitionOptions,
): Promise<Order> {
  return transition(tx, actor, { ...input, to: "PACKING", kind: "repack" }, options);
}
