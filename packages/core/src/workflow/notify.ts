import type { DbTx, WorkflowStatus } from "@woolrus/db";

export const ORDER_CHANGED_CHANNEL = "order_changed";

/** Id and status only, never PII: every signed-in subscriber receives it. */
export type OrderChangedEvent = { id: string; status: WorkflowStatus };

/** Postgres delivers the notification when `tx` commits, and drops it if it rolls back. */
export async function notifyOrderChanged(tx: DbTx, event: OrderChangedEvent): Promise<void> {
  await tx.$executeRaw`SELECT pg_notify(${ORDER_CHANGED_CHANNEL}, ${JSON.stringify(event)})`;
}

/**
 * Every order of the unit `order` is in (SPEC-combined-orders): a combined order's screens follow
 * any member, so a write on one of them notifies them all. The caller holds the unit's lock.
 */
export async function notifyUnitChanged(
  tx: DbTx,
  order: { id: string; groupId: string | null; status: WorkflowStatus },
): Promise<void> {
  if (order.groupId === null) return notifyOrderChanged(tx, { id: order.id, status: order.status });
  const members = await tx.order.findMany({
    where: { groupId: order.groupId },
    select: { id: true, status: true },
  });
  await notifyOrdersChanged(tx, members);
}

/** One statement for many orders (a priority recompute can touch hundreds). Same commit rules. */
export async function notifyOrdersChanged(
  tx: DbTx,
  events: readonly OrderChangedEvent[],
): Promise<void> {
  if (events.length === 0) return;
  const payloads = events.map((event) => JSON.stringify(event));
  await tx.$executeRaw`SELECT pg_notify(${ORDER_CHANGED_CHANNEL}, p) FROM unnest(${payloads}::text[]) AS p`;
}
