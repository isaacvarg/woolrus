import {
  RETURN_REASON_MAX,
  type RefundProposal,
  type RefundProposalInput,
  type RefundWithoutReturnInput,
  type ReturnView,
  WITHOUT_RETURN_STATUSES,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import {
  LIVE_LABEL_STATUSES,
  type ReturnLabelDeps,
  type ReturnLabelOptions,
  voidLiveReturnLabel,
} from "./labels";
import { loadReturn } from "./queries";
import {
  amountTotal,
  createRefundRows,
  formatMax,
  type Proposal,
  plan,
  propose,
  type RefundableReturn,
  returnSelect,
} from "./refund";

// Refund without return (SPEC-returns `refundWithoutReturn`): the parcel isn't worth sending back.
// From APPROVED or LABEL_SENT, the live return label is voided first, outside the transaction (a
// provider call; a refused void stops the refund). Then every line becomes NOT_RECEIVED with no
// restock, and the refund is one WooCommerce call without `restock_items`, made by the
// `return.refund` job like any other. The return closes when that call succeeds (`closeIfRefunded`).

const PROCEDURE = "returns.refundWithoutReturn";

function assertWithoutReturn(ret: Pick<RefundableReturn, "status" | "refunds">): void {
  if (!WITHOUT_RETURN_STATUSES.includes(ret.status)) {
    throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
      params: { from: ret.status, to: "CLOSED" },
    });
  }
  if (ret.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
}

/** The full price paid for every line, as if each came back unopened, with nothing restocked. */
function proposeFull(db: Db | DbTx, ret: RefundableReturn): Promise<Proposal> {
  return propose(db, {
    ...ret,
    items: ret.items.map((item) => ({ ...item, condition: null, restock: false })),
  });
}

/** The refund-without-return dialog's amounts: each line's full price paid, shipping 0. */
export async function refundWithoutReturnProposal(
  db: Db,
  actor: Actor,
  { returnId }: RefundProposalInput,
): Promise<RefundProposal> {
  assertCan(actor, "return.manage");
  const ret = await db.returnRequest.findUnique({ where: { id: returnId }, select: returnSelect });
  if (!ret) throw notFound();
  assertWithoutReturn(ret);
  const proposal = await proposeFull(db, ret);
  return {
    returnId,
    currency: proposal.basis.currency,
    lines: proposal.lines.map(({ item, amount }) => ({
      returnItemId: item.id,
      name: item.orderItem.name,
      sku: item.orderItem.sku,
      quantity: item.quantity,
      condition: "NOT_RECEIVED",
      restock: false,
      proposedCents: amountTotal(amount),
    })),
    shippingMaxCents: proposal.shippingMaxCents,
    refundableCents: proposal.refundableCents,
  };
}

/**
 * Refunds a return whose parcel won't come: voids its live label, marks every line Not received,
 * and commits one refund call without restock with its job. The return closes when it succeeds.
 */
export async function refundWithoutReturn(
  db: Db,
  actor: Actor,
  input: RefundWithoutReturnInput,
  deps: ReturnLabelDeps,
  options: ReturnLabelOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const reason = input.reason.trim();
  if (!reason) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  if (reason.length > RETURN_REASON_MAX) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.tooBig" });
  }
  const shippingCents = input.shippingCents ?? 0;
  const now = options.now ?? new Date();

  const found = await db.returnRequest.findUnique({
    where: { id: input.returnId },
    select: { status: true, refunds: { select: { id: true } } },
  });
  if (!found) throw notFound();
  // Only a return that can still be refunded this way loses its label; anything else (a replay
  // included) goes straight to the transaction, which refuses or replays it.
  if (WITHOUT_RETURN_STATUSES.includes(found.status) && found.refunds.length === 0) {
    await voidLiveReturnLabel(db, actor, input.returnId, reason, deps, { ...options, now });
  }

  try {
    return await db.$transaction(async (tx) => {
      const { returnId } = await withIdempotency(
        tx,
        input.idempotencyKey,
        PROCEDURE,
        actor,
        async () => {
          const { orderId } = await tx.returnRequest.findUniqueOrThrow({
            where: { id: input.returnId },
            select: { orderId: true },
          });
          // Two refunds of one order can't both take its last refundable cents.
          await lockOrder(tx, orderId);
          const ret = await tx.returnRequest.findUniqueOrThrow({
            where: { id: input.returnId },
            select: returnSelect,
          });
          assertWithoutReturn(ret);
          // A label bought while the void ran.
          const live = await tx.shippingLabel.count({
            where: { returnId: ret.id, status: { in: LIVE_LABEL_STATUSES } },
          });
          if (live > 0) throw new AppError("CONFLICT", "errors.returns.voidLabelFirst");

          const proposal = await proposeFull(tx, ret);
          const calls = plan(proposal, input.lines, shippingCents);
          const total = calls.reduce((sum, call) => sum + call.amountCents, 0);
          if (total > proposal.refundableCents) {
            throw new AppError("CONFLICT", "errors.returns.overRefund", undefined, {
              params: { max: formatMax(proposal.refundableCents, proposal.basis.currency) },
            });
          }
          await tx.returnItem.updateMany({
            where: { returnId: ret.id },
            data: { condition: "NOT_RECEIVED", restock: false },
          });
          await createRefundRows(tx, actor, ret.id, reason, calls);
          await recordAudit(tx, actor, {
            entityType: "ReturnRequest",
            entityId: ret.id,
            orderId: ret.orderId,
            action: "return.refund",
            after: {
              rmaNumber: ret.rmaNumber,
              amountCents: total,
              shippingCents,
              reason,
              withoutReturn: true,
              calls: calls.map((c) => ({ seq: c.seq, restockItems: c.restockItems })),
            },
            at: now,
          });
          return { returnId: ret.id };
        },
      );
      return loadReturn(tx, returnId);
    });
  } catch (error) {
    const winner = await raceWinner<{ returnId: string }>(
      db,
      input.idempotencyKey,
      PROCEDURE,
      actor,
    );
    if (winner) return loadReturn(db, winner.returnId);
    throw error;
  }
}
