import type { ReopenShippedInput, ReopenShippedResult } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { packageOwner, unitOrders } from "../combine/queries";
import { AppError, notFound } from "../errors";
import { raceWinner, storedResult, withIdempotency } from "../idempotency";
import { createTextNote } from "../notes/service";
import { type Actor, assertCan } from "../permissions";
import type { VoidLabelOptions } from "../qa/labels";
import { orderFlow } from "../workflow/flow";
import { transitionFor } from "../workflow/machine";
import { holderName } from "../workflow/people";
import { transition } from "../workflow/service";
import { clearRates, clearVerification, voidLiveLabels } from "./repack";

// Void and send back (SPEC-shipping "Void after ship"): an admin voids every live label of a
// Completed order and, only when none is left live, sends it back to QA or Packing to be shipped
// again. A combined order goes back as one, as force status moves it: its labels are the lead's.
// WooCommerce isn't told: the store keeps Completed until the order ships again.

const PROCEDURE = "shipping.reopenShippedOrder";

/** The target as the reopen's internal note names it; notes are written in English, like the push's. */
const targetName = { QA: "QA", PACKING: "Packing" } as const;

/**
 * A label the provider wouldn't void leaves the order Completed, and the result lists it; after a
 * retry or a write-off the same call with a new key goes through. Replays return the first answer.
 */
export async function reopenShippedOrder(
  db: Db,
  actor: Actor,
  { orderId, expectedVersion, to, reason, idempotencyKey }: ReopenShippedInput,
  options: VoidLabelOptions = {},
): Promise<ReopenShippedResult> {
  assertCan(actor, "label.voidShipped");
  assertCan(actor, "order.forceStatus");
  const why = reason.trim();
  if (!why) throw new AppError("BAD_REQUEST", "errors.validation");
  const previous = await db.$transaction((tx) =>
    storedResult<ReopenShippedResult>(tx, idempotencyKey, PROCEDURE, actor),
  );
  if (previous) return previous;

  // Before any void, which can't be undone: the move itself is checked again under the lock.
  const found = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, version: true },
  });
  if (!found) throw notFound();
  if (found.status !== "COMPLETED") {
    throw new AppError("CONFLICT", "errors.workflow.illegalTransition");
  }
  transitionFor(
    found.status,
    to,
    "forceStatus",
    await db.$transaction((tx) => orderFlow(tx, orderId)),
  );
  if (found.version !== expectedVersion) throw new AppError("CONFLICT", "errors.workflow.stale");

  const owner = await packageOwner(db, orderId);
  const live = await db.shippingLabel.findMany({
    where: { orderId: owner, status: { in: ["ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"] } },
    select: { id: true },
  });
  const blocked = await voidLiveLabels(db, actor, { owner, reason: why }, options);
  if (blocked.length > 0) {
    const result: ReopenShippedResult = { orderId, reopened: false, blocked };
    await db.idempotentRequest.upsert({
      where: { key: idempotencyKey },
      create: { key: idempotencyKey, procedure: PROCEDURE, userId: actor.userId, response: result },
      update: {},
    });
    return result;
  }

  const now = options.now ?? new Date();
  try {
    return await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, PROCEDURE, actor, async () => {
        // Locks the unit and checks the version and that nothing is live, once more.
        await transition(
          tx,
          actor,
          { orderId, expectedVersion, to, kind: "forceStatus", reason: why },
          { now },
        );
        const packages = await tx.package.findMany({
          where: { orderId: owner },
          select: { id: true },
        });
        const packageIds = packages.map((p) => p.id);
        await clearRates(tx, packageIds);
        if (to === "PACKING") await clearVerification(tx, packageIds);
        // The labels this call tried that are voided now; one written off meanwhile isn't.
        const voided = await tx.shippingLabel.findMany({
          where: { id: { in: live.map((l) => l.id) }, status: "VOIDED" },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        const by = await holderName(tx, actor.userId);
        const { orderIds } = await unitOrders(tx, orderId);
        for (const id of orderIds) {
          // Cleared, so the next ship posts the new tracking numbers.
          await tx.order.update({ where: { id }, data: { wooTrackingNoteId: null } });
          await createTextNote(tx, actor, {
            orderId: id,
            content: `Labels voided and order sent back to ${targetName[to]} by ${by}: ${why}`,
          });
          await recordAudit(tx, actor, {
            entityType: "Order",
            entityId: id,
            orderId: id,
            action: "order.reopenShipped",
            before: { status: "COMPLETED" },
            after: { status: to, reason: why, voidedLabelIds: voided.map((l) => l.id) },
            at: now,
          });
        }
        return { orderId, reopened: true, blocked: [] };
      }),
    );
  } catch (cause) {
    // A double submit that lost the race answers as the one that won.
    const won = await raceWinner<ReopenShippedResult>(db, idempotencyKey, PROCEDURE, actor);
    if (won) return won;
    throw cause;
  }
}
