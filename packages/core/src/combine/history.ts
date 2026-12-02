import type { CombinedActivityEntry, CombinedHistory } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { getOrderActivity } from "../activity/timeline";
import type { Actor } from "../permissions";

/**
 * The combined order page's merged history (SPEC-combined-orders "UI"): each member's own timeline,
 * built and filtered for the viewer exactly as its History tab is (SPEC-order-activity), tagged
 * with the member's order and merged newest first.
 */
export async function combinedHistory(
  db: DbTx,
  actor: Actor,
  members: readonly { id: string; number: string }[],
): Promise<CombinedHistory> {
  const feeds = await Promise.all(
    members.map(async (order) => ({
      order: { id: order.id, number: order.number },
      feed: await getOrderActivity(db, actor, { id: order.id }),
    })),
  );
  const visible = feeds[0]?.feed.visible ?? {
    timeline: false,
    details: false,
    summary: false,
    people: false,
  };
  const entries: CombinedActivityEntry[] = feeds
    .flatMap(({ order, feed }) => (feed.entries ?? []).map((entry) => ({ ...entry, order })))
    .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1));
  return {
    visible,
    ...(visible.timeline && { entries }),
    truncated: feeds.some(({ feed }) => feed.truncated),
  };
}
