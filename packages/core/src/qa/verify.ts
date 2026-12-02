import type { QaResult, SetVerifiedInput } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { storedResult, withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { claimExpiryMinutes, holdsClaim, isClaimLive, touchClaim } from "../workflow/claims";
import { orderFlow } from "../workflow/flow";
import { type LockedOrder, lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { type QaOptions, qaResult } from "./queries";

/**
 * Whether the order's QA verifies picked lines (pick → QA → pack) or package rows. A tap or scan
 * aimed at the other kind is refused. Read under the order lock.
 */
export async function assertVerifyTarget(
  tx: DbTx,
  orderId: string,
  target: "lines" | "packages",
): Promise<void> {
  const qaFirst = (await orderFlow(tx, orderId)).stageOrder === "PICK_QA_PACK";
  if (qaFirst && target === "packages") throw new AppError("CONFLICT", "errors.qa.verifyLines");
  if (!qaFirst && target === "lines") throw new AppError("CONFLICT", "errors.qa.verifyPackages");
}

// Per-item verification (SPEC-qa "Verification"). Like pick and pack writes, these don't bump
// Order.version: only the claim holder writes, and the order lock orders them against transitions.

/**
 * Locks the order (with its combined order's members, which share the status and claim) and checks
 * it is in QA under the actor's live claim. Run inside a transaction.
 */
export async function lockForQa(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<LockedOrder> {
  // Settings before the order lock: the lock order workflow uses everywhere.
  const expiry = await claimExpiryMinutes(tx);
  const { order } = await lockUnit(tx, orderId);
  if (order.status !== "QA") throw new AppError("CONFLICT", "errors.qa.notQa");
  if (!isClaimLive(order, expiry, now) || !holdsClaim(actor, order.claimedById)) {
    throw new AppError("CONFLICT", "errors.workflow.claimRequired");
  }
  return order;
}

const snapshot = (row: { qaVerifiedQuantity: number; quantity: number }) => ({
  verifiedQuantity: row.qaVerifiedQuantity,
  quantity: row.quantity,
});

/**
 * Tap: `true` verifies the row in full, `false` clears it. The same state again changes and
 * audits nothing, and a replayed key answers without looking at the order again. The row is a
 * package row, or a picked line when QA comes before packing.
 */
export async function setVerified(
  db: Db,
  actor: Actor,
  input: SetVerifiedInput,
  options: QaOptions = {},
): Promise<QaResult> {
  assertCan(actor, "order.qa");
  if (input.orderItemId !== undefined) {
    return setLineVerified(db, actor, { ...input, orderItemId: input.orderItemId }, options);
  }
  const { packageItemId, verified, idempotencyKey } = input;
  if (packageItemId === undefined) throw notFound();
  const { now = new Date() } = options;
  return db.$transaction(async (tx) => {
    const ref = await tx.packageItem.findUnique({
      where: { id: packageItemId },
      select: { package: { select: { orderId: true } } },
    });
    if (!ref) throw notFound();
    const { orderId } = ref.package;

    const replay = await storedResult<{ orderId: string }>(
      tx,
      idempotencyKey,
      "qa.setVerified",
      actor,
    );
    if (replay) {
      if (replay.orderId !== orderId) throw new AppError("CONFLICT", "errors.conflict");
      return qaResult(tx, orderId);
    }

    const order = await lockForQa(tx, actor, orderId, now);
    await assertVerifyTarget(tx, orderId, "packages");
    // Read after the lock, so a concurrent repack can't slip in between.
    const row = await tx.packageItem.findUnique({ where: { id: packageItemId } });
    if (!row) throw notFound();
    if (
      (await tx.shippingLabel.count({ where: { package: { orderId }, status: "PURCHASING" } })) > 0
    ) {
      throw new AppError("CONFLICT", "errors.qa.purchaseInProgress");
    }

    await withIdempotency(tx, idempotencyKey, "qa.setVerified", actor, async () => {
      const target = verified ? row.quantity : 0;
      if (row.qaVerifiedQuantity !== target) {
        await tx.packageItem.update({
          where: { id: row.id },
          data: {
            qaVerifiedQuantity: target,
            qaVerifiedAt: verified ? now : null,
            qaVerifiedById: verified ? actor.userId : null,
          },
        });
        await recordAudit(tx, actor, {
          entityType: "PackageItem",
          entityId: row.id,
          action: verified ? "packageItem.verify" : "packageItem.unverify",
          orderId,
          before: snapshot(row),
          after: snapshot({ ...row, qaVerifiedQuantity: target }),
          at: now,
        });
        await touchClaim(tx, actor, orderId, { now });
        await notifyOrderChanged(tx, { id: order.id, status: order.status });
      }
      return { orderId };
    });
    return qaResult(tx, orderId);
  });
}

const lineSnapshot = (row: { qaVerifiedQuantity: number; pickedQuantity: number }) => ({
  verifiedQuantity: row.qaVerifiedQuantity,
  quantity: row.pickedQuantity,
});

/** QA before packing: the tap on a picked line, verifying all its picked units or none. */
async function setLineVerified(
  db: Db,
  actor: Actor,
  { orderItemId, verified, idempotencyKey }: SetVerifiedInput & { orderItemId: string },
  { now = new Date() }: QaOptions,
): Promise<QaResult> {
  return db.$transaction(async (tx) => {
    const ref = await tx.orderItem.findUnique({
      where: { id: orderItemId },
      select: { orderId: true },
    });
    if (!ref) throw notFound();
    const { orderId } = ref;

    const replay = await storedResult<{ orderId: string }>(
      tx,
      idempotencyKey,
      "qa.setVerified",
      actor,
    );
    if (replay) {
      if (replay.orderId !== orderId) throw new AppError("CONFLICT", "errors.conflict");
      return qaResult(tx, orderId);
    }

    const order = await lockForQa(tx, actor, orderId, now);
    await assertVerifyTarget(tx, orderId, "lines");
    const row = await lineToVerify(tx, orderItemId);

    await withIdempotency(tx, idempotencyKey, "qa.setVerified", actor, async () => {
      const target = verified ? row.pickedQuantity : 0;
      if (row.qaVerifiedQuantity !== target) {
        await tx.orderItem.update({
          where: { id: row.id },
          data: {
            qaVerifiedQuantity: target,
            qaVerifiedAt: verified ? now : null,
            qaVerifiedById: verified ? actor.userId : null,
          },
        });
        await recordAudit(tx, actor, {
          entityType: "OrderItem",
          entityId: row.id,
          action: verified ? "orderItem.verify" : "orderItem.unverify",
          orderId,
          before: lineSnapshot(row),
          after: lineSnapshot({ ...row, qaVerifiedQuantity: target }),
          at: now,
        });
        await touchClaim(tx, actor, orderId, { now });
        await notifyOrderChanged(tx, { id: order.id, status: order.status });
      }
      return { orderId };
    });
    return qaResult(tx, orderId);
  });
}

/**
 * The line as QA verifies it, read under the order lock: physical, with units left after voids.
 * A service line or one voided to nothing has nothing to verify.
 */
export async function lineToVerify(tx: DbTx, orderItemId: string) {
  const row = await tx.orderItem.findUniqueOrThrow({
    where: { id: orderItemId },
    include: {
      product: { select: { physical: true } },
      voids: { where: { undoneAt: null }, select: { quantity: true } },
    },
  });
  const voided = row.voids.reduce((sum, v) => sum + v.quantity, 0);
  // A line whose product is gone counts as physical, as in the gates.
  if (!(row.product?.physical ?? true) || row.quantity - voided <= 0) {
    throw new AppError("CONFLICT", "errors.qa.lineNotVerifiable");
  }
  return row;
}
