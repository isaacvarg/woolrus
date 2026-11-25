import type { QaResult, ScanVerifyInput } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { type ScanMisses, scanMisses } from "../activity/record-scan-miss";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { storedResult, withIdempotency } from "../idempotency";
import { type Actor, assertCan, can } from "../permissions";
import { normalizeCode } from "../picking/codes";
import { matchingLines, notOnOrder } from "../picking/scan";
import { lineInclude } from "../picking/service";
import { touchClaim } from "../workflow/claims";
import { notifyOrderChanged } from "../workflow/notify";
import { type QaOptions, qaResult } from "./queries";
import { assertVerifyTarget, lockForQa } from "./verify";

// Scan to verify (SPEC-qa "Verification"): one scanned code is one unit on the first row of the
// focused package that still needs it. A refused scan throws, so it changes and audits nothing.

/**
 * Adds one verified unit to the package's first matching unfinished row, or, with no package (QA
 * before packing), to the first matching picked line still short. Idempotent on `scanId`.
 */
export async function scanVerify(
  db: Db,
  actor: Actor,
  { orderId, packageId, code, scanId }: ScanVerifyInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  assertCan(actor, "order.qa");
  const wanted = normalizeCode(code);
  const misses = scanMisses(db, actor, { stage: "QA", code: wanted, scanId });
  if (packageId === undefined) {
    return misses.settle(
      db.$transaction(async (tx) => {
        const exists = await tx.order.findUnique({ where: { id: orderId }, select: { id: true } });
        if (!exists) throw notFound();
        if (await storedResult(tx, scanId, "qa.scan", actor)) return qaResult(tx, orderId);
        const order = await lockForQa(tx, actor, orderId, now);
        await assertVerifyTarget(tx, orderId, "lines");
        await withIdempotency(tx, scanId, "qa.scan", actor, () =>
          scanLine(tx, actor, misses, { orderId, wanted, now }),
        );
        await notifyOrderChanged(tx, { id: order.id, status: order.status });
        return qaResult(tx, orderId);
      }),
    );
  }
  const scanning = db.$transaction(async (tx) => {
    const pkg = await tx.package.findUnique({
      where: { id: packageId },
      select: { orderId: true, discardedAt: true },
    });
    if (!pkg || pkg.discardedAt || pkg.orderId !== orderId) throw notFound();

    // A replay answers before the checks, which may no longer pass (the order moved on).
    if (await storedResult(tx, scanId, "qa.scan", actor)) return qaResult(tx, orderId);

    const order = await lockForQa(tx, actor, orderId, now);
    await assertVerifyTarget(tx, orderId, "packages");
    await withIdempotency(tx, scanId, "qa.scan", actor, async () => {
      if (
        (await tx.shippingLabel.count({ where: { package: { orderId }, status: "PURCHASING" } })) >
        0
      ) {
        throw new AppError("CONFLICT", "errors.qa.purchaseInProgress");
      }
      const items = await tx.orderItem.findMany({ where: { orderId }, include: lineInclude });
      const matching = matchingLines(items, wanted);
      const first = matching[0];
      if (!first) {
        const refusal = await notOnOrder(tx, wanted, can(actor, "product.manage"), SCAN_NOT_ON);
        throw misses.notOnOrder(refusal, { orderId, packageId });
      }
      const miss = { orderId, orderItemId: first.id, productName: first.name };

      const rows = await tx.packageItem.findMany({
        where: { package: { orderId }, orderItemId: { in: matching.map((m) => m.id) } },
        include: { package: { select: { number: true } } },
      });
      // Pick order across matching lines, then the order the rows were packed.
      const rank = new Map(matching.map((m, i) => [m.id, i]));
      rows.sort(
        (a, b) =>
          (rank.get(a.orderItemId) ?? 0) - (rank.get(b.orderItemId) ?? 0) ||
          a.packedAt.getTime() - b.packedAt.getTime(),
      );

      const here = rows.filter((r) => r.packageId === packageId);
      if (here.length === 0) {
        const other = rows[0];
        if (other) {
          const refusal = new AppError("CONFLICT", "errors.qa.scanOtherPackage", undefined, {
            params: { package: other.package.number },
          });
          // The box the refusal names.
          const there = { orderItemId: other.orderItemId, packageId: other.packageId };
          throw misses.refuse(refusal, { ...miss, ...there, kind: "OTHER_PACKAGE" });
        }
        // On the order but in no package (voided to nothing, or never packed).
        const refusal = new AppError("CONFLICT", SCAN_NOT_ON, undefined, {
          params: { name: first.name },
        });
        throw misses.refuse(refusal, { ...miss, packageId, kind: "NOT_ON_ORDER" });
      }
      const target = here.find((r) => r.qaVerifiedQuantity < r.quantity);
      if (!target) {
        const refusal = new AppError("CONFLICT", "errors.qa.scanAlreadyVerified", undefined, {
          params: { line: first.name },
        });
        throw misses.refuse(refusal, { ...miss, packageId, kind: "ALREADY_DONE" });
      }

      const verified = target.qaVerifiedQuantity + 1;
      const complete = verified === target.quantity;
      await tx.packageItem.update({
        where: { id: target.id },
        data: {
          qaVerifiedQuantity: verified,
          qaVerifiedAt: complete ? now : null,
          qaVerifiedById: complete ? actor.userId : null,
        },
      });
      await recordAudit(tx, actor, {
        entityType: "PackageItem",
        entityId: target.id,
        action: "packageItem.scan",
        orderId,
        before: { verifiedQuantity: target.qaVerifiedQuantity, quantity: target.quantity },
        after: { verifiedQuantity: verified, quantity: target.quantity },
        at: now,
      });
      await touchClaim(tx, actor, orderId, { now });
      await notifyOrderChanged(tx, { id: order.id, status: order.status });
      return { packageItemId: target.id };
    });
    return qaResult(tx, orderId);
  });
  return misses.settle(scanning);
}

const SCAN_NOT_ON = "errors.qa.scanNotOnOrder" as const;

/** QA before packing: one scanned unit onto the first matching picked line, in pick order. */
async function scanLine(
  tx: DbTx,
  actor: Actor,
  misses: ScanMisses,
  { orderId, wanted, now }: { orderId: string; wanted: string; now: Date },
): Promise<{ orderItemId: string }> {
  const items = await tx.orderItem.findMany({ where: { orderId }, include: lineInclude });
  // Work lines only: a voided or service line never matches, and reads as not on the order.
  const matching = matchingLines(items, wanted);
  const first = matching[0];
  if (!first) {
    const refusal = await notOnOrder(tx, wanted, can(actor, "product.manage"), SCAN_NOT_ON);
    throw misses.notOnOrder(refusal, { orderId });
  }
  const target = matching.find((m) => m.qaVerifiedQuantity < m.pickedQuantity);
  if (!target) {
    const refusal = new AppError("CONFLICT", "errors.qa.scanLineAlreadyVerified", undefined, {
      params: { line: first.name },
    });
    throw misses.refuse(refusal, {
      orderId,
      orderItemId: first.id,
      productName: first.name,
      kind: "ALREADY_DONE",
    });
  }

  const verified = target.qaVerifiedQuantity + 1;
  const complete = verified === target.pickedQuantity;
  await tx.orderItem.update({
    where: { id: target.id },
    data: {
      qaVerifiedQuantity: verified,
      qaVerifiedAt: complete ? now : null,
      qaVerifiedById: complete ? actor.userId : null,
    },
  });
  await recordAudit(tx, actor, {
    entityType: "OrderItem",
    entityId: target.id,
    action: "orderItem.scan",
    orderId,
    before: { verifiedQuantity: target.qaVerifiedQuantity, quantity: target.pickedQuantity },
    after: { verifiedQuantity: verified, quantity: target.pickedQuantity },
    at: now,
  });
  await touchClaim(tx, actor, orderId, { now });
  return { orderItemId: target.id };
}
