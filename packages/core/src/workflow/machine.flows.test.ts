import type { WorkflowStatus } from "@woolrus/db";
import { describe, expect, it } from "vitest";
import {
  canTransition,
  carrierFlow,
  type GateKind,
  stageTarget,
  type TransitionKind,
  transitionFor,
  transitionKinds,
  workflowStatuses,
  type ZoneFlow,
} from "./machine";

// SPEC-zones success criterion 5: for each flow, every kind from every status to every status is
// either the listed move (with its gate) or illegalTransition. Spelled out apart from machine.ts.

const active = ["PENDING", "PICKING", "PACKING", "QA", "READY"] as const;
type Move = [WorkflowStatus, WorkflowStatus, TransitionKind, GateKind | null];

const corrections: Move[] = [
  ["READY", "PACKING", "repack", "noLiveLabels"],
  ...active.map((from): Move => [from, "ON_HOLD", "hold", null]),
  ...active.map((to): Move => ["ON_HOLD", to, "resume", null]),
  ...[...active, "ON_HOLD" as const].map(
    (from): Move => [from, "CANCELLED", "cancel", "noLiveLabels"],
  ),
];

const flows: { name: string; flow: ZoneFlow; moves: Move[] }[] = [
  {
    name: "carrier labels, pick → pack → QA",
    flow: { stageOrder: "PICK_PACK_QA", shippingMode: "CARRIER_LABELS" },
    moves: [
      ["PENDING", "PICKING", "beginPicking", null],
      ["PICKING", "PACKING", "completePicking", "picked"],
      ["PACKING", "QA", "completePacking", "packed"],
      ["QA", "READY", "completeQa", "verified"],
      ["READY", "COMPLETED", "ship", "shippable"],
      ...corrections,
    ],
  },
  {
    name: "freight, pick → pack → QA",
    flow: { stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
    moves: [
      ["PENDING", "PICKING", "beginPicking", null],
      ["PICKING", "PACKING", "completePicking", "picked"],
      ["PACKING", "QA", "completePacking", "palletsPacked"],
      ["QA", "READY", "completeQa", "verifiedNoLabels"],
      // No ship: `freight` completes these orders with its own pickedUp move.
      ["READY", "COMPLETED", "pickedUp", "freightBooked"],
      ...corrections,
    ],
  },
  {
    name: "freight, pick → QA → pack",
    flow: { stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
    moves: [
      ["PENDING", "PICKING", "beginPicking", null],
      ["PICKING", "QA", "completePicking", "picked"],
      ["QA", "PACKING", "completeQa", "itemsVerified"],
      ["PACKING", "READY", "completePacking", "palletsPacked"],
      ["READY", "COMPLETED", "pickedUp", "freightBooked"],
      ...corrections,
    ],
  },
];

describe("stageTarget", () => {
  it("is where each stage completion lands in the flow", () => {
    const qaFirst: ZoneFlow = { stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" };
    expect(stageTarget(qaFirst, "completePicking")).toBe("QA");
    expect(stageTarget(qaFirst, "completeQa")).toBe("PACKING");
    expect(stageTarget(qaFirst, "completePacking")).toBe("READY");
    expect(stageTarget(carrierFlow, "completePicking")).toBe("PACKING");
    expect(stageTarget(carrierFlow, "completePacking")).toBe("QA");
    expect(stageTarget(carrierFlow, "completeQa")).toBe("READY");
  });
});

describe.each(flows)("workflow machine: $name", ({ flow, moves }) => {
  const combinations = workflowStatuses.flatMap((from) =>
    workflowStatuses.flatMap((to) => transitionKinds.map((kind) => ({ from, to, kind }))),
  );

  it.each(combinations)("$from → $to by $kind", ({ from, to, kind }) => {
    const listed = moves.find(([f, t, k]) => f === from && t === to && k === kind);
    if (kind === "forceStatus") {
      expect(canTransition(from, to, kind, flow)).toBe(from !== to);
      return;
    }
    expect(canTransition(from, to, kind, flow)).toBe(listed !== undefined);
    if (listed) {
      expect(transitionFor(from, to, kind, flow)).toMatchObject({ kind, gate: listed[3] });
    } else {
      expect(() => transitionFor(from, to, kind, flow)).toThrow(
        expect.objectContaining({
          kind: "CONFLICT",
          messageKey: "errors.workflow.illegalTransition",
        }),
      );
    }
  });
});
