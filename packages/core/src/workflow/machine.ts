import type { ShippingMode, StageOrder, WorkflowStatus } from "@woolrus/db";
import { AppError } from "../errors";
import type { Permission } from "../permissions";

// The order workflow as data (SPEC-workflow "State machine"). Pure: who holds the claim, what the
// gates read and where a held order resumes to are the transition service's job.

export const workflowStatuses = [
  "PENDING",
  "PICKING",
  "PACKING",
  "QA",
  "READY",
  "COMPLETED",
  "ON_HOLD",
  "CANCELLED",
] as const satisfies readonly WorkflowStatus[];

const activeStatuses = [
  "PENDING",
  "PICKING",
  "PACKING",
  "QA",
  "READY",
] as const satisfies readonly WorkflowStatus[];
const terminalStatuses: readonly WorkflowStatus[] = ["COMPLETED", "CANCELLED"];

export const transitionKinds = [
  "beginPicking",
  "completePicking",
  "completePacking",
  "completeQa",
  "ship",
  "repack",
  "hold",
  "resume",
  "cancel",
  "forceStatus",
  "pickedUp",
] as const;
export type TransitionKind = (typeof transitionKinds)[number];

export type GateKind =
  | "picked"
  | "packed"
  | "verified"
  | "shippable"
  | "noLiveLabels"
  | "palletsPacked"
  | "verifiedNoLabels"
  | "itemsVerified"
  | "freightBooked";

/** What a zone decides about its orders' flow (SPEC-zones "Zone-aware workflow"). */
export type ZoneFlow = { stageOrder: StageOrder; shippingMode: ShippingMode };

/** Standard's flow, and every order's before zones: pick → pack → QA with carrier labels. */
export const carrierFlow: ZoneFlow = { stageOrder: "PICK_PACK_QA", shippingMode: "CARRIER_LABELS" };

export type Transition = {
  kind: TransitionKind;
  from: readonly WorkflowStatus[];
  to: readonly WorkflowStatus[];
  permission: Permission;
  /** `claims`: the actor takes the claim. `holds`: the actor must hold a live claim. */
  claim: "claims" | "holds" | "none";
  gate: GateKind | null;
  reasonRequired: boolean;
};

/** The carrier-label table (pick → pack → QA, rates and labels): Standard's, unchanged by zones. */
export const transitions: readonly Transition[] = [
  {
    kind: "beginPicking",
    from: ["PENDING"],
    to: ["PICKING"],
    permission: "order.pick",
    claim: "claims",
    gate: null,
    reasonRequired: false,
  },
  {
    kind: "completePicking",
    from: ["PICKING"],
    to: ["PACKING"],
    permission: "order.pick",
    claim: "holds",
    gate: "picked",
    reasonRequired: false,
  },
  {
    kind: "completePacking",
    from: ["PACKING"],
    to: ["QA"],
    permission: "order.pack",
    claim: "holds",
    gate: "packed",
    reasonRequired: false,
  },
  {
    kind: "completeQa",
    from: ["QA"],
    to: ["READY"],
    permission: "order.qa",
    claim: "holds",
    gate: "verified",
    reasonRequired: false,
  },
  {
    kind: "ship",
    from: ["READY"],
    to: ["COMPLETED"],
    permission: "order.ship",
    claim: "none",
    gate: "shippable",
    reasonRequired: false,
  },
  {
    kind: "repack",
    from: ["READY"],
    to: ["PACKING"],
    permission: "order.repack",
    claim: "none",
    gate: "noLiveLabels",
    reasonRequired: true,
  },
  {
    kind: "hold",
    from: activeStatuses,
    to: ["ON_HOLD"],
    permission: "order.hold",
    claim: "none",
    gate: null,
    reasonRequired: true,
  },
  {
    // The machine allows any active status; the service only accepts the order's heldFromStatus.
    kind: "resume",
    from: ["ON_HOLD"],
    to: activeStatuses,
    permission: "order.hold",
    claim: "none",
    gate: null,
    reasonRequired: false,
  },
  {
    kind: "cancel",
    from: [...activeStatuses, "ON_HOLD"],
    to: ["CANCELLED"],
    permission: "order.cancel",
    claim: "none",
    gate: "noLiveLabels",
    reasonRequired: true,
  },
  {
    kind: "forceStatus",
    from: workflowStatuses,
    to: workflowStatuses,
    permission: "order.forceStatus",
    claim: "none",
    gate: null,
    reasonRequired: true,
  },
];

/**
 * Freight's Ready → Completed (SPEC-freight "Picked up"): an Admin records that the carrier
 * collected the pallets. No claim; the booking must be booked with no re-quote pending.
 */
const pickedUp: Transition = {
  kind: "pickedUp",
  from: ["READY"],
  to: ["COMPLETED"],
  permission: "freight.pickup",
  claim: "none",
  gate: "freightBooked",
  reasonRequired: false,
};

/**
 * Freight (pick → pack → QA): packing builds pallets and fetches no rates, QA verifies items and
 * buys nothing, and nothing ships from Ready here: the carrier's pickup completes the order.
 */
const freightTransitions: readonly Transition[] = transitions.flatMap((t): Transition[] => {
  if (t.kind === "ship") return [pickedUp];
  if (t.kind === "completePacking") return [{ ...t, gate: "palletsPacked" }];
  if (t.kind === "completeQa") return [{ ...t, gate: "verifiedNoLabels" }];
  return [t];
});

/**
 * Freight, pick → QA → pack: QA verifies the picked lines (no packages yet) and hands the order to
 * Packing, which builds pallets and finishes it to Ready. Nothing ships from Ready here either.
 */
const qaFirstTransitions: readonly Transition[] = freightTransitions.map((t): Transition => {
  if (t.kind === "completePicking") return { ...t, to: ["QA"] };
  if (t.kind === "completeQa") return { ...t, to: ["PACKING"], gate: "itemsVerified" };
  if (t.kind === "completePacking") return { ...t, to: ["READY"] };
  return t;
});

/** The transition table for a zone's flow (SPEC-zones "Zone-aware workflow"). */
export function transitionsFor(flow: ZoneFlow): readonly Transition[] {
  if (flow.stageOrder === "PICK_QA_PACK") return qaFirstTransitions;
  return flow.shippingMode === "FREIGHT" ? freightTransitions : transitions;
}

/** The stage completions: the moves whose target depends only on the flow. */
export type StageCompletion = "completePicking" | "completePacking" | "completeQa";

/** Where a stage completion takes an order in the flow: completeQa is QA → Packing in pick → QA → pack. */
export function stageTarget(flow: ZoneFlow, kind: StageCompletion): WorkflowStatus {
  const to = transitionsFor(flow).find((t) => t.kind === kind)?.to;
  if (to?.length !== 1) throw new Error(`No single target for ${kind}`);
  return to[0] as WorkflowStatus;
}

/**
 * The rule for a kind, whatever the order's status or zone: what a caller needs before reading the
 * order. Every flow asks the same permission for a kind.
 */
export function ruleFor(kind: TransitionKind): Transition {
  const rule = [...transitions, pickedUp].find((t) => t.kind === kind);
  if (!rule) throw new Error(`No transition rule for ${kind}`);
  return rule;
}

export function canTransition(
  from: WorkflowStatus,
  to: WorkflowStatus,
  kind: TransitionKind,
  flow: ZoneFlow = carrierFlow,
): boolean {
  return (
    from !== to &&
    transitionsFor(flow).some((t) => t.kind === kind && t.from.includes(from) && t.to.includes(to))
  );
}

/**
 * The rule for one move in the zone's flow, or `CONFLICT` / `errors.workflow.illegalTransition`.
 * Force skips gates, except that it never takes a COMPLETED order back into a non-terminal status
 * while live labels exist.
 */
export function transitionFor(
  from: WorkflowStatus,
  to: WorkflowStatus,
  kind: TransitionKind,
  flow: ZoneFlow = carrierFlow,
): Transition {
  if (!canTransition(from, to, kind, flow))
    throw new AppError("CONFLICT", "errors.workflow.illegalTransition");
  const rule = transitionsFor(flow).find((t) => t.kind === kind) as Transition;
  if (kind === "forceStatus" && from === "COMPLETED" && !terminalStatuses.includes(to)) {
    return { ...rule, gate: "noLiveLabels" };
  }
  return rule;
}
