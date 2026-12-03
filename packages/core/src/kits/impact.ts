import type { KitSaveImpact } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { claimExpiryMinutes, isClaimLive } from "../workflow/claims";
import { reresolveLineMatch } from "./jobs";
import { activeKitMatcher } from "./lines";
import { worked } from "./resolvable";

// A kit save's impact (SPEC-kits "UI"): how many untouched orders `kits.reresolve` will update, and
// how many in-progress orders keep what they had and show as out of date. Counted on the save's
// transaction, after its writes, so it describes the kit as saved.

export const noImpact: KitSaveImpact = { willUpdate: 0, markedOutOfDate: 0 };

/**
 * Open orders with an automatically resolved store line this save changes: a line the kit built,
 * or one its source now resolves to it (a variation's own kit wins, as in resolution). Each order
 * is split the way `resolvableLineIds` would split its line: pending, unclaimed and unworked lines
 * update; any other is marked out of date. A line an Admin set by hand (`MANUAL`) is neither.
 */
export async function saveImpact(tx: DbTx, kitId: string, now: Date): Promise<KitSaveImpact> {
  const kit = await tx.kit.findUniqueOrThrow({
    where: { id: kitId },
    select: { sourceProductId: true, sourceVariationId: true, archivedAt: true },
  });
  const candidates = await tx.orderItem.findMany({
    where: {
      AND: [
        reresolveLineMatch(kitId, kit),
        { OR: [{ kitResolution: null }, { kitResolution: "AUTO" }] },
      ],
      order: { status: { notIn: ["COMPLETED", "CANCELLED"] } },
    },
    select: {
      id: true,
      orderId: true,
      kitId: true,
      productId: true,
      variationId: true,
      wooLineItemId: true,
      order: { select: { status: true, claimedById: true, claimedAt: true } },
    },
  });
  if (candidates.length === 0) return noImpact;
  const matcher = await activeKitMatcher(tx, candidates);
  const lines = candidates.filter((l) => l.kitId === kitId || matcher(l) === kitId);
  if (lines.length === 0) return noImpact;

  const [expiryMinutes, unworked] = await Promise.all([
    claimExpiryMinutes(tx),
    tx.orderItem.findMany({
      where: { id: { in: lines.map((l) => l.id) }, NOT: worked, components: { none: worked } },
      select: { id: true },
    }),
  ]);
  const unworkedIds = new Set(unworked.map((l) => l.id));
  const willUpdate = new Set<string>();
  const markedOutOfDate = new Set<string>();
  for (const line of lines) {
    const resolvable =
      line.order.status === "PENDING" &&
      !isClaimLive(line.order, expiryMinutes, now) &&
      unworkedIds.has(line.id);
    (resolvable ? willUpdate : markedOutOfDate).add(line.orderId);
  }
  return { willUpdate: willUpdate.size, markedOutOfDate: markedOutOfDate.size };
}

/** Adds up the impacts of several saves (Create all suggested kits). */
export const addImpact = (a: KitSaveImpact, b: KitSaveImpact): KitSaveImpact => ({
  willUpdate: a.willUpdate + b.willUpdate,
  markedOutOfDate: a.markedOutOfDate + b.markedOutOfDate,
});
