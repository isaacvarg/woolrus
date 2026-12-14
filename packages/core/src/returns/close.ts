import {
  type CloseReturnInput,
  REFUNDABLE_RETURN_STATUSES,
  RETURN_REASON_MAX,
  type ReturnView,
} from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";
import { createRefundRows, type PlannedRefundCall, type StoredRefundLine } from "./refund";

// Ending an inspected return without a refund (SPEC-returns `closeReturn`, and `rejectReturn` from
// INSPECTED/UNANNOUNCED). No money moves, but the restock lines are on the shelf, so they go back to
// stock through one 0-amount WooCommerce refund with `restock_items` (open question 2: WooCommerce
// accepts it; checked on the dev store in #372). The admin's decision is final at once: the return
// is CLOSED or REJECTED now, and the restock call runs as a `return.refund` job; `closeIfRefunded`
// marks the lines `restockedAt` when it succeeds.

/** Checks the reason an admin gives for ending a return: required, at most `RETURN_REASON_MAX`. */
export function returnEndReason(reason: string): string {
  const why = reason.trim();
  if (!why) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  if (why.length > RETURN_REASON_MAX) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.tooBig" });
  }
  return why;
}

/**
 * The one 0-amount call that restocks a return's restock lines, rows of the same WooCommerce line
 * joined; none when nothing restocks.
 */
export function restockOnlyCalls(
  items: readonly { quantity: number; restock: boolean; wooLineItemId: number | null }[],
): PlannedRefundCall[] {
  const units = new Map<number, number>();
  for (const item of items) {
    if (!item.restock) continue;
    if (item.wooLineItemId === null) {
      throw new AppError("CONFLICT", "errors.returns.storeOrderMissing");
    }
    units.set(item.wooLineItemId, (units.get(item.wooLineItemId) ?? 0) + item.quantity);
  }
  if (units.size === 0) return [];
  const lines = [...units].map(
    ([wooLineItemId, quantity]): StoredRefundLine => ({
      wooLineItemId,
      quantity,
      refundCents: 0,
      taxes: [],
    }),
  );
  return [{ seq: 1, restockItems: true, amountCents: 0, shippingCents: 0, lines }];
}

/**
 * Moves an `INSPECTED` or `UNANNOUNCED` return to `CLOSED` (close without refund) or `REJECTED`,
 * with the reason, and queues the restock call for its restock lines. A return whose refund has
 * started is refused (`errors.returns.refundStarted`).
 */
export async function endInspectedReturn(
  db: Db,
  actor: Actor,
  returnId: string,
  to: "CLOSED" | "REJECTED",
  why: string,
  now: Date,
): Promise<ReturnView> {
  return db.$transaction(async (tx) => {
    const found = await tx.returnRequest.findUnique({
      where: { id: returnId },
      select: { orderId: true },
    });
    if (!found) throw notFound();
    await lockOrder(tx, found.orderId);
    const ret = await tx.returnRequest.findUniqueOrThrow({
      where: { id: returnId },
      select: {
        status: true,
        rmaNumber: true,
        refunds: { select: { id: true } },
        items: {
          select: { quantity: true, restock: true, orderItem: { select: { wooLineItemId: true } } },
        },
      },
    });
    if (!REFUNDABLE_RETURN_STATUSES.includes(ret.status)) {
      throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
        params: { from: ret.status, to },
      });
    }
    if (ret.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
    assertReturnTransition(ret.status, to);

    const calls = restockOnlyCalls(
      ret.items.map((item) => ({ ...item, wooLineItemId: item.orderItem.wooLineItemId })),
    );
    await tx.returnRequest.update({
      where: { id: returnId },
      data: { status: to, closedAt: now, closedReason: why, closedById: actor.userId },
    });
    await createRefundRows(tx, actor, returnId, why, calls);
    const restocked = ret.items.filter((i) => i.restock).reduce((sum, i) => sum + i.quantity, 0);
    await recordAudit(tx, actor, {
      entityType: "ReturnRequest",
      entityId: returnId,
      orderId: found.orderId,
      action: to === "CLOSED" ? "return.close" : "return.reject",
      before: { status: ret.status },
      after: { rmaNumber: ret.rmaNumber, status: to, reason: why, restockUnits: restocked },
      at: now,
    });
    return loadReturn(tx, returnId);
  });
}

/** Closes an inspected return without a refund; its restock lines still go back to stock. */
export async function closeReturn(
  db: Db,
  actor: Actor,
  { returnId, reason }: CloseReturnInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  return endInspectedReturn(db, actor, returnId, "CLOSED", returnEndReason(reason), now);
}
