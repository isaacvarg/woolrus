import type { DbTx } from "@woolrus/db";
import { claimExpiryMinutes, isClaimLive } from "../workflow/claims";

// Which sold-as lines may be rebuilt (SPEC-kits "Which lines can change"): `isUntouched` narrowed to
// one line's components, so a note elsewhere on the order doesn't block it.

/**
 * The order's sold-as line ids whose order is `PENDING` with no live claim, and none of whose
 * components has been picked, packed, QA-verified, voided (even undone), or given a quality issue
 * or note.
 */
export async function resolvableLineIds(
  tx: DbTx,
  orderId: string,
  now: Date,
): Promise<Set<string>> {
  const expiryMinutes = await claimExpiryMinutes(tx);
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, claimedById: true, claimedAt: true },
  });
  if (order.status !== "PENDING" || isClaimLive(order, expiryMinutes, now)) return new Set();

  const lines = await tx.orderItem.findMany({
    where: { orderId, kitId: { not: null } },
    select: {
      id: true,
      components: {
        select: {
          pickedQuantity: true,
          qaVerifiedQuantity: true,
          _count: { select: { packageItems: true, voids: true, qualityIssues: true, notes: true } },
        },
      },
    },
  });
  return new Set(
    lines
      .filter((line) =>
        line.components.every(
          (c) =>
            c.pickedQuantity === 0 &&
            c.qaVerifiedQuantity === 0 &&
            c._count.packageItems + c._count.voids + c._count.qualityIssues + c._count.notes === 0,
        ),
      )
      .map((line) => line.id),
  );
}
