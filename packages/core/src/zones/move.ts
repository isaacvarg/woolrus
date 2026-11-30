import type { Db, DbTx, Order, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { clearTrips } from "../packing/trips";
import { type Actor, assertCan } from "../permissions";
import { orderFlow } from "../workflow/flow";
import { liveLabelStatuses } from "../workflow/gates";
import { lockOrder } from "../workflow/lock";
import type { ZoneFlow } from "../workflow/machine";
import { notifyOrderChanged } from "../workflow/notify";
import { userWorksIn } from "./access";

// Moving an order to another zone (SPEC-zones "Moving an order"). Finished work is kept: picks,
// packages and QA checks. The order lands on the first stage of the new zone's order that it
// hasn't completed. Like `transition`, this writes Order.status, but it is no machine move: the
// status may stay the same while the zone, and so the flow, changes under it.

type Stage = "pick" | "pack" | "qa";

const stagesOf = (flow: ZoneFlow): readonly Stage[] =>
  flow.stageOrder === "PICK_QA_PACK" ? ["pick", "qa", "pack"] : ["pick", "pack", "qa"];

/** The stage an active status is working on, in any flow; Ready has done them all. */
const stageAt: Partial<Record<WorkflowStatus, Stage>> = {
  PENDING: "pick",
  PICKING: "pick",
  PACKING: "pack",
  QA: "qa",
};

/**
 * Where an order in `status` (an active one) lands when it moves from a zone with flow `from` to
 * one with `to`. Picking always carries over. Packing carries over only within one shipping mode:
 * parcel boxes aren't pallets, nor the other way round. QA carries over into a pick → QA → pack
 * zone (packages verified means every line was), but into a pick → pack → QA zone only when it
 * verified those same packages: packed first and not re-packed.
 */
export function landingStatus(
  status: WorkflowStatus,
  from: ZoneFlow,
  to: ZoneFlow,
): WorkflowStatus {
  const order = stagesOf(from);
  const current = stageAt[status];
  const doneBefore = current === undefined ? order.length : order.indexOf(current);
  const doneInOld = new Set(order.slice(0, doneBefore));

  const done = new Set<Stage>();
  if (doneInOld.has("pick")) done.add("pick");
  if (doneInOld.has("pack") && from.shippingMode === to.shippingMode) done.add("pack");
  if (doneInOld.has("qa")) {
    const packagesVerified = from.stageOrder === "PICK_PACK_QA" && done.has("pack");
    if (to.stageOrder === "PICK_QA_PACK" || packagesVerified) done.add("qa");
  }

  const next = stagesOf(to).find((stage) => !done.has(stage));
  if (next === "pick") return status === "PICKING" ? "PICKING" : "PENDING";
  if (next === "pack") return "PACKING";
  if (next === "qa") return "QA";
  return "READY";
}

/**
 * Whether `freight` has booked the order with a carrier; a booked order can't change zone.
 * `freight` registers it, so `zones` doesn't depend on `freight`. With none, nothing is booked.
 */
export type FreightBookedHook = (tx: DbTx, orderId: string) => Promise<boolean>;

let freightBookedHook: FreightBookedHook | null = null;

/** Registers (or, with null, removes) the freight booked check. */
export function setFreightBookedHook(hook: FreightBookedHook | null): void {
  freightBookedHook = hook;
}

export type MoveOrderToZoneInput = {
  orderId: string;
  zoneId: string;
  reason: string;
  expectedVersion: number;
};

const closedStatuses: readonly WorkflowStatus[] = ["COMPLETED", "CANCELLED"];

/**
 * Leaving freight, a booking still waiting for a quote is cancelled, as cancelling the order does,
 * so it can't linger once the order no longer belongs to the board. A BOOKED one refused the move,
 * and back in a freight zone, reaching Ready reopens a cancelled booking (SPEC-freight).
 */
async function cancelWaitingBooking(tx: DbTx, actor: Actor, orderId: string, now: Date) {
  const booking = await tx.freightBooking.findUnique({
    where: { orderId },
    select: { id: true, status: true },
  });
  if (booking?.status !== "NEEDS_QUOTE") return;
  await tx.freightBooking.update({
    where: { id: booking.id },
    data: { status: "CANCELLED", version: { increment: 1 } },
  });
  await recordAudit(tx, actor, {
    entityType: "FreightBooking",
    entityId: booking.id,
    action: "cancel",
    before: { status: booking.status },
    after: { status: "CANCELLED", reason: "order.moveZone" },
    at: now,
  });
}

export async function moveOrderToZone(
  db: Db,
  actor: Actor,
  { orderId, zoneId, reason, expectedVersion }: MoveOrderToZoneInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<Order> {
  assertCan(actor, "order.moveZone");
  const reasonText = reason.trim();
  if (!reasonText) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }

  return db.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.version !== expectedVersion) throw new AppError("CONFLICT", "errors.workflow.stale");
    if (closedStatuses.includes(order.status)) {
      throw new AppError("CONFLICT", "errors.zones.orderClosed");
    }
    if (order.zoneId === zoneId) throw new AppError("CONFLICT", "errors.zones.sameZone");

    // FOR SHARE: zone update and archive lock the zone FOR UPDATE around their open-order check.
    const [target] = await tx.$queryRaw<
      {
        name: string;
        archived_at: Date | null;
        stage_order: ZoneFlow["stageOrder"];
        shipping_mode: ZoneFlow["shippingMode"];
      }[]
    >`SELECT name, archived_at, stage_order::text AS stage_order, shipping_mode::text AS shipping_mode
      FROM zones WHERE id = ${zoneId}::uuid FOR SHARE`;
    if (!target) throw notFound();
    if (target.archived_at !== null) throw new AppError("CONFLICT", "errors.zones.archived");

    const liveLabels = await tx.shippingLabel.count({
      where: { status: { in: [...liveLabelStatuses] }, package: { orderId } },
    });
    if (liveLabels > 0) throw new AppError("CONFLICT", "errors.zones.liveLabels");
    if (freightBookedHook && (await freightBookedHook(tx, orderId))) {
      throw new AppError("CONFLICT", "errors.zones.freightBooked");
    }

    const fromFlow = await orderFlow(tx, orderId);
    const toFlow: ZoneFlow = { stageOrder: target.stage_order, shippingMode: target.shipping_mode };
    const source = await tx.zone.findUniqueOrThrow({
      where: { id: order.zoneId },
      select: { name: true },
    });

    const held = order.status === "ON_HOLD";
    const working = held ? order.heldFromStatus : order.status;
    const landed = working ? landingStatus(working, fromFlow, toFlow) : null;
    const status = held ? order.status : (landed as WorkflowStatus);
    const heldFromStatus = held ? landed : null;
    const moved = status !== order.status;
    // The claim goes with the stage: kept while the order stays where it is, if its holder works in
    // the new zone (claims never outlive zone access).
    const keepsClaim =
      !moved && order.claimedById !== null && (await userWorksIn(tx, order.claimedById, zoneId));

    const updated = await tx.order.update({
      where: { id: orderId },
      data: {
        zoneId,
        zoneSource: "MANUAL",
        zoneRuleId: null,
        status,
        heldFromStatus,
        version: { increment: 1 },
        ...(moved ? { statusChangedAt: now } : {}),
        ...(keepsClaim ? {} : { claimedById: null, claimedAt: null }),
        // Freight quotes nothing; a rate job still running for the old zone is discarded.
        ...(toFlow.shippingMode === "FREIGHT" ? { rateGeneration: { increment: 1 } } : {}),
      },
    });

    if (fromFlow.shippingMode === "FREIGHT" && toFlow.shippingMode !== "FREIGHT") {
      await cancelWaitingBooking(tx, actor, orderId, now);
    }
    if (toFlow.shippingMode === "FREIGHT") {
      await tx.shippingRate.deleteMany({ where: { package: { orderId } } });
      await tx.package.updateMany({
        where: { orderId },
        data: { ratesStatus: "NONE", ratesFetchedAt: null, rateErrors: [] },
      });
    }
    // Back into Packing, as by a repack: the packages change, so their checks start over.
    if (landed === "PACKING" && working !== "PACKING") {
      await clearTrips(tx, orderId);
      await tx.packageItem.updateMany({
        where: { package: { orderId }, qaVerifiedQuantity: { gt: 0 } },
        data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
      });
    }

    if (moved) {
      await tx.orderStageEvent.create({
        data: {
          orderId,
          fromStatus: order.status,
          toStatus: status,
          actorId: actor.userId,
          stationId: actor.stationId,
          reason: reasonText,
          at: now,
        },
      });
    }
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: orderId,
      orderId,
      action: "order.moveZone",
      before: {
        zone: source.name,
        zoneId: order.zoneId,
        status: order.status,
        heldFromStatus: order.heldFromStatus,
        version: order.version,
      },
      after: {
        zone: target.name,
        zoneId,
        status,
        heldFromStatus,
        version: updated.version,
        reason: reasonText,
      },
      at: now,
    });
    // One notification refreshes every zone's queues and counts (they're keyed by prefix).
    await notifyOrderChanged(tx, { id: orderId, status });
    return updated;
  });
}
