import type { RejectReturnInput, ReturnView } from "@woolrus/contracts";
import { REFUNDABLE_RETURN_STATUSES } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { endInspectedReturn, returnEndReason } from "./close";
import {
  LIVE_LABEL_STATUSES,
  type ReturnLabelDeps,
  type ReturnLabelOptions,
  voidLiveReturnLabel,
} from "./labels";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";

// Cancelling a return whose parcel never came (SPEC-returns "Refunds", `rejectReturn`). Its live
// return label is voided first, outside the transaction (a provider call); a refused void stops the
// cancel. A cancelled return is `REJECTED` without `receivedAt`, so its units are returnable again
// (`notCancelled` in lines.ts).

/** Statuses a return is cancelled from: the parcel hasn't come. */
const CANCELLABLE = new Set(["APPROVED", "LABEL_SENT"]);

/**
 * A refund without return that is under way or went through keeps the return from being cancelled;
 * one that failed doesn't (cancel is one way out of it, Retry the other).
 */
function assertNoLiveRefund(refunds: readonly { status: string }[]): void {
  if (refunds.some((r) => r.status !== "FAILED")) {
    throw new AppError("CONFLICT", "errors.returns.refundStarted");
  }
}

/**
 * Cancels an `APPROVED` or `LABEL_SENT` return (voids its live label, then `REJECTED`), or refuses
 * an `INSPECTED` or `UNANNOUNCED` one, whose restock lines still go back to stock (close.ts).
 */
export async function rejectReturn(
  db: Db,
  actor: Actor,
  { returnId, reason }: RejectReturnInput,
  deps: ReturnLabelDeps,
  options: ReturnLabelOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const why = returnEndReason(reason);
  const now = options.now ?? new Date();

  const found = await db.returnRequest.findUnique({
    where: { id: returnId },
    select: { status: true, refunds: { select: { status: true } } },
  });
  if (!found) throw notFound();
  if (REFUNDABLE_RETURN_STATUSES.includes(found.status)) {
    return endInspectedReturn(db, actor, returnId, "REJECTED", why, now);
  }
  if (CANCELLABLE.has(found.status)) {
    assertNoLiveRefund(found.refunds);
    await voidLiveReturnLabel(db, actor, returnId, why, deps, { ...options, now });
  }

  return db.$transaction(async (tx) => {
    const { orderId } = await tx.returnRequest.findUniqueOrThrow({
      where: { id: returnId },
      select: { orderId: true },
    });
    await lockOrder(tx, orderId);
    const current = await tx.returnRequest.findUniqueOrThrow({
      where: { id: returnId },
      select: { status: true, rmaNumber: true, refunds: { select: { status: true } } },
    });
    if (!CANCELLABLE.has(current.status)) {
      throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
        params: { from: current.status, to: "REJECTED" },
      });
    }
    assertNoLiveRefund(current.refunds);
    // A label bought while the void ran.
    const live = await tx.shippingLabel.count({
      where: { returnId, status: { in: LIVE_LABEL_STATUSES } },
    });
    if (live > 0) throw new AppError("CONFLICT", "errors.returns.voidLabelFirst");

    assertReturnTransition(current.status, "REJECTED");
    await tx.returnRequest.update({
      where: { id: returnId },
      data: { status: "REJECTED", closedAt: now, closedReason: why, closedById: actor.userId },
    });
    await recordAudit(tx, actor, {
      entityType: "ReturnRequest",
      entityId: returnId,
      orderId,
      action: "return.reject",
      before: { status: current.status },
      after: { rmaNumber: current.rmaNumber, status: "REJECTED", reason: why, cancelled: true },
      at: now,
    });
    return loadReturn(tx, returnId);
  });
}
