import type { DbTx, WorkflowStatus } from "@woolrus/db";
import { clearTrips } from "../packing/trips";
import type { ZoneFlow } from "../workflow/machine";

// Where a combined order stands when orders join or leave it (SPEC-combined-orders "Combining" step 3
// and "Splitting"). Combine and split move members straight to a stage, as a zone move does: they
// aren't machine moves, so they write the stage event and the resets themselves.

/** The active statuses in the zone's stage order: Pending < Picking < Packing < QA < Ready, or QA before Packing. */
export function stageOrder(flow: ZoneFlow): readonly WorkflowStatus[] {
  return flow.stageOrder === "PICK_QA_PACK"
    ? ["PENDING", "PICKING", "QA", "PACKING", "READY"]
    : ["PENDING", "PICKING", "PACKING", "QA", "READY"];
}

/** The earliest of `statuses` in the zone's stage order. */
export function earliestStage(flow: ZoneFlow, statuses: readonly WorkflowStatus[]): WorkflowStatus {
  const order = stageOrder(flow);
  const ranks = statuses.map((s) => order.indexOf(s)).filter((r) => r >= 0);
  return order[Math.min(...ranks)] ?? "PENDING";
}

/** Whether `status` comes after Packing in the zone's stage order, so its boxes were checked. */
export function pastPacking(flow: ZoneFlow, status: WorkflowStatus): boolean {
  const order = stageOrder(flow);
  return order.indexOf(status) > order.indexOf("PACKING");
}

/**
 * The shared boxes changed: as a repack does, their QA verification, box confirmation and saved
 * check trips go, and rates no longer hold. Picked quantities and packed units stay.
 */
export async function resetBoxChecks(tx: DbTx, leadId: string): Promise<void> {
  await clearTrips(tx, leadId);
  await tx.packageItem.updateMany({
    where: { package: { orderId: leadId }, qaVerifiedQuantity: { gt: 0 } },
    data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
  });
  await tx.package.updateMany({
    where: { orderId: leadId, ratesStatus: { not: "NONE" } },
    data: { ratesStatus: "STALE" },
  });
}

/** Line QA (pick → QA → pack) no longer stands once an order is back before QA: picks may change. */
export async function resetLineQa(tx: DbTx, orderId: string): Promise<void> {
  await tx.orderItem.updateMany({
    where: { orderId, qaVerifiedQuantity: { gt: 0 } },
    data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
  });
}
