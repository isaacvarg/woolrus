import type { DbTx } from "@woolrus/db";
import { liveLabelStatuses } from "../workflow/gates";

/**
 * Which of these orders are Completed with labels but none live any more: all voided or written off
 * (SPEC-shipping A1 "Labels voided"), so an order nobody sent back is noticed. A member of a combined
 * order goes by its lead's labels. Freight ships without labels, so a voided leftover there says
 * nothing.
 */
export async function labelsVoided(db: DbTx, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT o.id
    FROM orders o
    JOIN zones z ON z.id = o.zone_id
    LEFT JOIN order_groups g ON g.id = o.group_id
    JOIN shipping_labels l ON l.order_id = COALESCE(g.lead_order_id, o.id)
    WHERE o.id = ANY(${[...orderIds]}::uuid[])
      AND o.status = 'COMPLETED' AND z.shipping_mode <> 'FREIGHT'
    GROUP BY o.id
    HAVING BOOL_OR(l.status::text IN ('VOIDED', 'WRITTEN_OFF'))
      AND NOT BOOL_OR(l.status::text = ANY(${[...liveLabelStatuses]}::text[]))`;
  return new Set(rows.map((r) => r.id));
}
