import type { DbTx, Prisma } from "@woolrus/db";
import { claimExpiryMinutes, isClaimLive } from "../workflow/claims";

// SPEC-kits "Which lines can change": `isUntouched` (sync/changes.ts) narrowed to one store line and
// its components, so an order note, or work on another line, doesn't hold this one back.

/** Any trace of floor work on a line, even an undone void. */
export const worked = {
  OR: [
    { pickedQuantity: { gt: 0 } },
    { pickStatus: { not: "PENDING" } },
    { qaVerifiedQuantity: { gt: 0 } },
    { packageItems: { some: {} } },
    { voids: { some: {} } },
    { qualityIssues: { some: {} } },
    { notes: { some: {} } },
  ],
} satisfies Prisma.OrderItemWhereInput;

/**
 * The order's store lines that may be (re-)resolved now: the order is `PENDING` with no live
 * claim, and neither the line nor any of its components has been picked, packed, QA-verified,
 * voided, or given a quality issue or note. A plain line counts too, since it may become a sold-as
 * line. Call it under the order's lock.
 */
export async function resolvableLineIds(
  tx: DbTx,
  orderId: string,
  now: Date,
): Promise<Set<string>> {
  const expiryMinutes = await claimExpiryMinutes(tx);
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, claimedById: true, claimedAt: true },
  });
  if (order?.status !== "PENDING" || isClaimLive(order, expiryMinutes, now)) {
    return new Set();
  }
  const lines = await tx.orderItem.findMany({
    where: {
      orderId,
      wooLineItemId: { not: null },
      NOT: worked,
      components: { none: worked },
    },
    select: { id: true },
  });
  return new Set(lines.map((l) => l.id));
}
