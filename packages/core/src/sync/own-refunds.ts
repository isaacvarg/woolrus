import type { DbTx, Prisma } from "@woolrus/db";
import { toCents } from "../units";

// Refunds Woolrus made itself (SPEC-returns "Store-sync edit"): `returns` refunds a Completed order,
// and the store showing it is only catching up, as with the Completed push. A refund is ours when
// its id is a `ReturnRefund.wooRefundId`, or when its reason carries the marker `returns` appends
// (`refundMarker` in returns/refund.ts), which covers a refund whose response was lost. Any other
// refund is external and still flagged.

/** A refund as the order payload lists it: `{ id, reason, total }`, the total negative. */
export type PayloadRefund = { id: number; reason: string; cents: number };

/** `[Woolrus R10234-1/1]`: the RMA number and the call's seq. */
const OWN_MARKER = /\[Woolrus [^\]\s]+\/\d+\]/;

export const hasOwnRefundMarker = (reason: string): boolean => OWN_MARKER.test(reason);

/** The refunds in a stored or incoming WooCommerce order payload. */
export function payloadRefunds(raw: Prisma.JsonValue | Prisma.InputJsonValue): PayloadRefund[] {
  const refunds = (raw as { refunds?: unknown } | null)?.refunds;
  if (!Array.isArray(refunds)) return [];
  return refunds.map((refund) => {
    const { id, reason, total } = refund as { id?: unknown; reason?: unknown; total?: unknown };
    return {
      id: typeof id === "number" ? id : 0,
      reason: typeof reason === "string" ? reason : "",
      cents: Math.abs(toCents(String(total ?? "0"))),
    };
  });
}

/** The ids among `refunds` that are Woolrus's own. */
export async function ownRefundIds(
  tx: DbTx,
  refunds: readonly PayloadRefund[],
): Promise<Set<number>> {
  const own = new Set(refunds.filter((r) => hasOwnRefundMarker(r.reason)).map((r) => r.id));
  const unknown = refunds.map((r) => r.id).filter((id) => id > 0 && !own.has(id));
  if (unknown.length > 0) {
    const rows = await tx.returnRefund.findMany({
      where: { wooRefundId: { in: unknown } },
      select: { wooRefundId: true },
    });
    for (const row of rows) if (row.wooRefundId !== null) own.add(row.wooRefundId);
  }
  return own;
}

/** The refunded total, positive, leaving out Woolrus's own refunds. */
export function externalRefundedCents(
  refunds: readonly PayloadRefund[],
  own: ReadonlySet<number>,
): number {
  return refunds.reduce((sum, r) => (own.has(r.id) ? sum : sum + r.cents), 0);
}
