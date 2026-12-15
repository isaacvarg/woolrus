import type { RetryRefundInput, ReturnView } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { enqueue } from "../enqueue";
import { AppError, notFound } from "../errors";
import { queues } from "../jobs";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { loadReturn } from "./queries";

// Retrying a refund call WooCommerce refused, or that gave up (SPEC-returns "Refund and restock",
// step 4). The row goes back to PENDING as it was (amount, lines, reason, seq) with a new
// `return.refund` job, so the job's marker check still finds a refund an earlier try made.

/** A closed or rejected return has nothing left to refund. */
const FINISHED = new Set(["CLOSED", "REJECTED"]);

/** Sends a FAILED refund call again: PENDING, its error cleared, and its job queued. */
export async function retryRefund(
  db: Db,
  actor: Actor,
  { returnId, refundId }: RetryRefundInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  return db.$transaction(async (tx) => {
    const found = await tx.returnRefund.findFirst({
      where: { id: refundId, returnId },
      select: { return: { select: { orderId: true } } },
    });
    if (!found) throw notFound();
    // The job takes the same lock to close the return; a retry never races it.
    await lockOrder(tx, found.return.orderId);
    const row = await tx.returnRefund.findUniqueOrThrow({
      where: { id: refundId },
      select: {
        status: true,
        seq: true,
        error: true,
        return: { select: { status: true, rmaNumber: true, orderId: true } },
      },
    });
    if (row.status !== "FAILED") throw new AppError("CONFLICT", "errors.returns.refundNotFailed");
    if (FINISHED.has(row.return.status)) {
      throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
        params: { from: row.return.status, to: "CLOSED" },
      });
    }

    await tx.returnRefund.update({
      where: { id: refundId },
      data: { status: "PENDING", error: null },
    });
    await enqueue(tx, queues.returnRefund, { refundId });
    await recordAudit(tx, actor, {
      entityType: "ReturnRequest",
      entityId: returnId,
      orderId: row.return.orderId,
      action: "return.refund.retry",
      before: { status: "FAILED", error: row.error },
      after: { rmaNumber: row.return.rmaNumber, seq: row.seq, status: "PENDING" },
      at: now,
    });
    return loadReturn(tx, returnId);
  });
}
