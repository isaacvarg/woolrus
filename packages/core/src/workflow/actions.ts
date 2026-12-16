import type { OrderAction } from "@woolrus/contracts";
import type { WorkflowStatus } from "@woolrus/db";
import { type Actor, can } from "../permissions";
import { claimPermission, holdsClaim } from "./claims";
import { isFreight } from "./flow";
import {
  canTransition,
  carrierFlow,
  ruleFor,
  type StageCompletion,
  stageTarget,
  type TransitionKind,
  type ZoneFlow,
} from "./machine";

// What the caller may do to an order, for the detail page's buttons (SPEC-workflow "Reads"). Built
// from the machine, permissions and the claim, never from gates: a completion refused by its gate
// is still offered so the person sees what's missing. The server re-checks everything anyway.

export type ActionSubject = {
  status: WorkflowStatus;
  heldFromStatus: WorkflowStatus | null;
  /** The holder of a live claim; null when unclaimed or expired. */
  liveClaimHolderId: string | null;
  /** A store change is flagged for review. */
  externalChange?: boolean;
  /** The order's zone's flow; absent reads as Standard's. */
  flow?: ZoneFlow;
  /** It is in a live combined order (SPEC-combined-orders). */
  combined?: boolean;
};

/** Statuses an order can be combined in: active and not held. */
const combinable: readonly WorkflowStatus[] = ["PENDING", "PICKING", "PACKING", "QA", "READY"];

/** The stage completions, which need the actor's live claim; where each goes depends on the flow. */
const completions: readonly StageCompletion[] = [
  "completePicking",
  "completePacking",
  "completeQa",
];

export function allowedActions(actor: Actor, order: ActionSubject): OrderAction[] {
  const { status, heldFromStatus, liveClaimHolderId, flow = carrierFlow } = order;
  const mine = holdsClaim(actor, liveClaimHolderId);
  const othersClaim = liveClaimHolderId !== null && !mine;
  const allowed = (kind: TransitionKind, to: WorkflowStatus) =>
    can(actor, ruleFor(kind).permission) && canTransition(status, to, kind, flow);

  const actions: OrderAction[] = [];

  // Like the server, never over someone else's live claim: that's a takeover.
  if (allowed("beginPicking", "PICKING") && !othersClaim) actions.push("beginPicking");
  for (const kind of completions) {
    if (mine && allowed(kind, stageTarget(flow, kind))) actions.push(kind as OrderAction);
  }

  const claimWith = claimPermission[status];
  if (claimWith && can(actor, claimWith)) {
    if (liveClaimHolderId === null) actions.push("claim");
    if (othersClaim) actions.push("takeOver");
  }
  if (liveClaimHolderId !== null && (mine || actor.roles.includes("ADMIN"))) {
    actions.push("release");
  }

  if (allowed("hold", "ON_HOLD")) actions.push("hold");
  if (heldFromStatus && allowed("resume", heldFromStatus)) actions.push("resume");
  // Cancelling a combined order's member splits it out first, which only an Admin may do.
  if (allowed("cancel", "CANCELLED") && (!order.combined || can(actor, "order.combine"))) {
    actions.push("cancel");
  }
  // Force can reach any other status; the dialog picks which.
  if (can(actor, "order.forceStatus")) actions.push("forceStatus");
  // Freight ships without labels, so there it is only Force status.
  if (
    status === "COMPLETED" &&
    can(actor, "order.forceStatus") &&
    can(actor, "label.voidShipped") &&
    !isFreight(flow)
  ) {
    actions.push("reopenShipped");
  }
  // Completed and cancelled orders stay in their zone (SPEC-zones "Moving an order").
  if (can(actor, "order.moveZone") && status !== "COMPLETED" && status !== "CANCELLED") {
    actions.push("moveZone");
  }
  if (order.externalChange && can(actor, "order.resolveExternalChange")) {
    actions.push("resolveExternalChange");
  }
  // Combine (or add orders to its combined order) at any active stage; the server refuses after a
  // label. A member can be split out (SPEC-combined-orders "UI").
  if (can(actor, "order.combine") && combinable.includes(status)) actions.push("combine");
  if (can(actor, "order.combine") && order.combined) actions.push("split");
  return actions;
}
