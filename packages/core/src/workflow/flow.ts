import type { DbTx } from "@woolrus/db";
import { notFound } from "../errors";
import type { ZoneFlow } from "./machine";

// An order's flow comes from its zone (SPEC-zones "Zone-aware workflow"). A zone's flow can't
// change while it has an open order (zones/service.ts), so reading it under the order's lock is
// as good as locking the zone.

/** The stage order and shipping mode of the order's zone. */
export async function orderFlow(tx: DbTx, orderId: string): Promise<ZoneFlow> {
  const row = await tx.order.findUnique({
    where: { id: orderId },
    select: { zone: { select: { stageOrder: true, shippingMode: true } } },
  });
  if (!row) throw notFound();
  return row.zone;
}

/** Freight zones pack pallets and never quote rates or buy labels. */
export const isFreight = (flow: Pick<ZoneFlow, "shippingMode">) => flow.shippingMode === "FREIGHT";
