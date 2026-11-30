import type { PackApprovalInput } from "@woolrus/contracts";
import type { Db, DbTx, Order, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { requestRateFetch } from "../carriers/rates";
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
import { lockOrder } from "./lock";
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
  { orderId, expectedVersion, to, kind, reason, approval }: TransitionInput,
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
  const order = await lockOrder(tx, orderId);
  if (order.version !== expectedVersion) throw new AppError("CONFLICT", "errors.workflow.stale");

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
  const updated = await tx.order.update({
    where: { id: orderId },
    data: {
      status: to,
      statusChangedAt: now,
      version: { increment: 1 },
      claimedById: claims ? actor.userId : null,
      claimedAt: claims ? now : null,
      holdReason: to === "ON_HOLD" ? reasonText : null,
      heldFromStatus:
        to === "ON_HOLD" && activeStatuses.includes(order.status) ? order.status : null,
      completedAt: to === "COMPLETED" ? now : null,
    },
  });

  await tx.orderStageEvent.create({
    data: {
      orderId,
      fromStatus: order.status,
      toStatus: to,
      actorId: actor.userId,
      stationId: actor.stationId,
      reason: reasonText,
      at: now,
    },
  });
  await recordAudit(tx, actor, {
    entityType: "Order",
    entityId: orderId,
    orderId,
    action: `order.${kind}`,
    before: { status: order.status, version: order.version },
    after: { status: to, version: updated.version, ...(reasonText ? { reason: reasonText } : {}) },
    at: now,
  });
  // SPEC-packing A1: leaving Packing for QA saves the trips as they stand (completePacking and an
  // Admin's forceStatus alike, including from a hold placed in Packing: decision 16, skipping the
  // gate hides nothing); any way back into Packing deletes them, as QA verification is reset.
  // An approval is recorded only for the trips it let through; its id goes on their rows.
  const fromPacking =
    order.status === "PACKING" ||
    (order.status === "ON_HOLD" && order.heldFromStatus === "PACKING");
  // The stage after Packing: QA, or Ready when QA came first (SPEC-zones).
  if (fromPacking && to === stageTarget(flow, "completePacking")) {
    const approvalId = await recordPackApproval(tx, actor, { orderId, approval, snapshot, now });
    // The gate's own evaluation when it ran (it reads trips only in Packing), so the saved rows
    // are exactly what it passed.
    const evaluated =
      snapshot && order.status === "PACKING"
        ? snapshot.packages.map((p) => ({ packageId: p.id, number: p.number, trips: p.trips }))
        : undefined;
    await saveTrips(tx, orderId, { now, approvalId, evaluated });
  } else if (to === "PACKING") await clearTrips(tx, orderId);
  // Back to picking, the lines' QA (pick → QA → pack) no longer stands: picks may change.
  if (to === "PENDING" || to === "PICKING") {
    await tx.orderItem.updateMany({
      where: { orderId, qaVerifiedQuantity: { gt: 0 } },
      data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
    });
  }
  // A freight order gets its booking on reaching Ready, and loses it with a cancel (SPEC-freight).
  if (isFreight(flow)) await followFreightOrder(tx, actor, updated, to, kind);
  await notifyOrderChanged(tx, { id: orderId, status: to });

  // FR-PACK-07: rates for every package, on this transaction so a rolled-back move asks for none.
  // Freight zones quote nothing: their orders are booked outside Woolrus (SPEC-zones).
  if (kind === "completePacking" && !isFreight(flow)) {
    return { ...updated, rateGeneration: await requestRateFetch(tx, orderId) };
  }
  return updated;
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

/** Any non-terminal status → Cancelled, with a reason and no live labels. */
export function cancel(
  db: Db,
  actor: Actor,
  input: ReasonInput,
  options?: TransitionOptions,
): Promise<Order> {
  return db.$transaction((tx) =>
    transition(tx, actor, { ...input, to: "CANCELLED", kind: "cancel" }, options),
  );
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
