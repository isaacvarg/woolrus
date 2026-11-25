import type { PackResult, SetPlacardAppliedInput } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, type UnmetCondition } from "../errors";
import { packResult } from "../packing/queries";
import { lockPackage } from "../packing/service";
import { type Actor, assertCan } from "../permissions";
import { touchClaim } from "../workflow/claims";
import { setPalletsPackedHook } from "../workflow/gates";
import { notifyOrderChanged } from "../workflow/notify";

// Require placards (SPEC-freight "Require placards", amends packing): with
// `Settings.freightRequirePlacards` on, packing a freight order can't finish until every live
// pallet's placard is printed (`placardPrintedAt`, by Admin or QA) and ticked Applied by the packer
// (`placardAppliedAt`). Off, placards are optional and the gate asks nothing more.

/**
 * The pallets packed gate's extra conditions: one `errors.freight.placardsMissing` per live pallet
 * whose placard isn't printed and applied, when the setting is on.
 */
export async function placardsUnmet(tx: DbTx, orderId: string): Promise<UnmetCondition[]> {
  const settings = await tx.settings.findFirst({ select: { freightRequirePlacards: true } });
  if (!settings?.freightRequirePlacards) return [];
  const waiting = await tx.package.findMany({
    where: {
      orderId,
      kind: "PALLET",
      discardedAt: null,
      OR: [{ placardPrintedAt: null }, { placardAppliedAt: null }],
    },
    orderBy: { number: "asc" },
    select: { number: true },
  });
  return waiting.map((p) => ({
    messageKey: "errors.freight.placardsMissing",
    params: { package: p.number },
  }));
}

// Registered on import: `workflow` asks the hook without depending on `freight`. The package index
// imports this module, so every app has it.
setPalletsPackedHook(placardsUnmet);

/**
 * The packer ticks a printed placard Applied, or unticks it. A packing write: the order must be in
 * Packing under the actor's claim. Only a printed pallet placard can be applied.
 */
export async function setPlacardApplied(
  db: Db,
  actor: Actor,
  { packageId, applied }: SetPlacardAppliedInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    if (pkg.kind !== "PALLET") throw new AppError("CONFLICT", "errors.packing.kindNotAllowed");
    if (applied && !pkg.placardPrintedAt)
      throw new AppError("CONFLICT", "errors.freight.placardNotPrinted");
    const wasApplied = pkg.placardAppliedAt !== null;
    if (wasApplied !== applied) {
      await tx.package.update({
        where: { id: packageId },
        data: applied
          ? { placardAppliedAt: now, placardAppliedById: actor.userId }
          : { placardAppliedAt: null, placardAppliedById: null },
      });
      await recordAudit(tx, actor, {
        entityType: "Package",
        entityId: packageId,
        orderId: order.id,
        action: "package.setPlacardApplied",
        before: { number: pkg.number, placardApplied: wasApplied },
        after: { number: pkg.number, placardApplied: applied },
        at: now,
      });
      await notifyOrderChanged(tx, { id: order.id, status: order.status });
    }
    await touchClaim(tx, actor, order.id, { now });
    return packResult(tx, order.id);
  });
}
