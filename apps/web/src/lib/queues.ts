import type { QueueStage, ShippingMode, StageOrder } from "@woolrus/contracts";
import type { Route } from "next";

/** The floor queues in nav order, with their URL slug (`/queue/on-hold`) and nav message key. */
export const queues = [
  { stage: "PENDING", slug: "pending", label: "nav.pending" },
  { stage: "PICKING", slug: "picking", label: "nav.picking" },
  { stage: "PACKING", slug: "packing", label: "nav.packing" },
  { stage: "QA", slug: "qa", label: "nav.qa" },
  { stage: "READY", slug: "ready", label: "nav.ready" },
  { stage: "ON_HOLD", slug: "on-hold", label: "nav.onHold" },
] as const satisfies readonly { stage: QueueStage; slug: string; label: string }[];

export type Queue = (typeof queues)[number];

export function queueBySlug(slug: string): Queue | undefined {
  return queues.find((queue) => queue.slug === slug);
}

const byStage = (stage: QueueStage) => queues.find((queue) => queue.stage === stage) as Queue;

/**
 * A zone's queues in its stage order (SPEC-zones "Queues and UI"): Standard is Pending, Picking,
 * Packing, QA, Ready; a pick → QA → pack zone puts QA before Packing. Freight zones have no Ready
 * queue (`freight` gives them the Freight board instead). On hold always comes last.
 */
export function queuesFor(zone: { stageOrder: StageOrder; shippingMode: ShippingMode }): Queue[] {
  const stages: QueueStage[] =
    zone.stageOrder === "PICK_QA_PACK"
      ? ["PENDING", "PICKING", "QA", "PACKING"]
      : ["PENDING", "PICKING", "PACKING", "QA"];
  if (zone.shippingMode !== "FREIGHT") stages.push("READY");
  stages.push("ON_HOLD");
  return stages.map(byStage);
}

/** A floor path inside a zone's area: `zonePath(id, "/queue/pending")` → `/z/<id>/queue/pending`. */
export function zonePath(zoneId: string, path: `/${string}`): Route {
  return `/z/${zoneId}${path}` as Route;
}

/** What the floor UI needs of a zone the actor works in. */
export type FloorZone = {
  id: string;
  name: string;
  stageOrder: StageOrder;
  shippingMode: ShippingMode;
};

/** The cookie that remembers a user's last zone. One per user: stations are shared by people. */
export const zoneCookieName = (userId: string) => `woolrus-zone-${userId}`;
