import { describe, expect, it } from "vitest";
import { evaluateGate, type GatePackage, type GateSnapshot } from "./gates";
import type { GateKind } from "./machine";

// SPEC-zones criterion 6: the freight gates, on snapshots built by hand.

const pallet = (overrides: Partial<GatePackage> = {}): GatePackage => ({
  id: "pkg-1",
  number: 1,
  kind: "PALLET",
  hasBox: false,
  hasDimensions: true,
  weightOz: 12_800,
  maxWeightOz: null,
  hasOverrideReason: false,
  trips: [],
  items: [{ orderItemId: "line-1", quantity: 2, qaVerified: true, lotUnits: 0, wrongItemLots: [] }],
  unacknowledgedTrips: 0,
  boxConfirmRequired: false,
  boxConfirmed: false,
  selectedRates: 0,
  activeLabels: 0,
  liveLabels: 0,
  ...overrides,
});

const snapshot = (overrides: Partial<GateSnapshot> = {}): GateSnapshot => ({
  status: "PACKING",
  lines: [
    {
      id: "line-1",
      name: "Drum",
      quantity: 2,
      voidedQuantity: 0,
      physical: true,
      pickStatus: "PICKED",
      pickedQuantity: 2,
      needsLot: false,
    },
  ],
  packages: [pallet()],
  openCriticalIssues: 0,
  overMaxMode: "WARN",
  shippingMode: "FREIGHT",
  ...overrides,
});

const keys = (kind: GateKind, snap: GateSnapshot) =>
  evaluateGate(kind, snap).map((u) => u.messageKey.replace("errors.workflow.gate.", ""));

describe("palletsPacked gate", () => {
  it("passes with every unit on complete pallets and no hook", () => {
    expect(evaluateGate("palletsPacked", snapshot())).toEqual([]);
  });

  it("fails with a box", () => {
    const snap = snapshot({ packages: [pallet({ kind: "BOX", hasBox: true })] });
    expect(evaluateGate("palletsPacked", snap)).toEqual([
      { messageKey: "errors.workflow.gate.packageNotPallet", params: { package: 1 } },
    ]);
  });

  it("treats a package of no stated kind as a box", () => {
    const { kind: _kind, ...untyped } = pallet();
    expect(keys("palletsPacked", snapshot({ packages: [untyped] }))).toEqual(["packageNotPallet"]);
  });

  it("fails with a pallet missing a dimension", () => {
    const snap = snapshot({ packages: [pallet({ hasDimensions: false })] });
    expect(keys("palletsPacked", snap)).toEqual(["packageNoBox", "palletNoDimensions"]);
  });

  it("fails with a pallet missing its weight", () => {
    expect(keys("palletsPacked", snapshot({ packages: [pallet({ weightOz: null })] }))).toEqual([
      "packageNoWeight",
    ]);
  });

  it("fails with an unassigned unit", () => {
    const items = [
      { orderItemId: "line-1", quantity: 1, qaVerified: false, lotUnits: 0, wrongItemLots: [] },
    ];
    expect(keys("palletsPacked", snapshot({ packages: [pallet({ items })] }))).toEqual([
      "lineUnderPacked",
    ]);
  });

  it("in pick → QA → pack, also fails with a wrong-item lot or an open Critical issue", () => {
    // Packing is the last stage there: no QA after it would catch either.
    const items = [
      {
        orderItemId: "line-1",
        quantity: 2,
        qaVerified: false,
        lotUnits: 2,
        wrongItemLots: ["L-9"],
      },
    ];
    const snap = snapshot({ packages: [pallet({ items })], openCriticalIssues: 1 });
    expect(keys("palletsPacked", { ...snap, stageOrder: "PICK_QA_PACK" })).toEqual([
      "lotWrongItem",
      "criticalIssueOpen",
    ]);
    // In pick → pack → QA, QA (verifiedNoLabels) checks them after packing.
    expect(keys("palletsPacked", { ...snap, stageOrder: "PICK_PACK_QA" })).toEqual([]);
  });

  it("adds what the pallets packed hook reported", () => {
    const placards = { messageKey: "errors.workflow.gate.palletNoDimensions" as const, params: {} };
    expect(evaluateGate("palletsPacked", snapshot({ palletHookUnmet: [placards] }))).toEqual([
      placards,
    ]);
  });
});

describe("packed gate in a carrier-label zone", () => {
  it("fails with a pallet, which a move from freight can leave behind", () => {
    const snap = snapshot({ shippingMode: "CARRIER_LABELS" });
    expect(evaluateGate("packed", snap)).toEqual([
      { messageKey: "errors.workflow.gate.packageNotBox", params: { package: 1 } },
    ]);
    expect(keys("packed", { ...snap, shippingMode: undefined })).toEqual(["packageNotBox"]);
  });
});

describe("verifiedNoLabels gate", () => {
  it("passes without rates or labels once every item is verified", () => {
    expect(evaluateGate("verifiedNoLabels", snapshot({ status: "QA" }))).toEqual([]);
    // The carrier gate wants a rate and a label on the same snapshot.
    expect(keys("verified", snapshot({ status: "QA" }))).toEqual([
      "packageNoRate",
      "packageNoLabel",
    ]);
  });

  it("fails with an unverified item or an open Critical issue", () => {
    const items = [
      { orderItemId: "line-1", quantity: 2, qaVerified: false, lotUnits: 0, wrongItemLots: [] },
    ];
    const snap = snapshot({ status: "QA", packages: [pallet({ items })], openCriticalIssues: 1 });
    expect(keys("verifiedNoLabels", snap)).toEqual(["packageNotVerified", "criticalIssueOpen"]);
  });
});

describe("itemsVerified gate (QA before packing)", () => {
  const line = snapshot().lines[0] as GateSnapshot["lines"][number];
  const qaFirst = (overrides: Partial<GateSnapshot> = {}) =>
    snapshot({
      status: "QA",
      packages: [],
      lines: [{ ...line, qaVerifiedQuantity: 2 }],
      ...overrides,
    });

  it("passes with every picked unit verified and no packages", () => {
    expect(evaluateGate("itemsVerified", qaFirst())).toEqual([]);
  });

  it("fails with a line not fully verified, naming it", () => {
    const snap = qaFirst({ lines: [{ ...line, qaVerifiedQuantity: 1 }] });
    expect(evaluateGate("itemsVerified", snap)).toEqual([
      {
        messageKey: "errors.workflow.gate.lineNotVerified",
        params: { line: "Drum", verified: 1, expected: 2 },
      },
    ]);
    // A line of no stated verification reads as none verified.
    expect(keys("itemsVerified", qaFirst({ lines: [line] }))).toEqual(["lineNotVerified"]);
  });

  it("fails with an open Critical issue", () => {
    expect(keys("itemsVerified", qaFirst({ openCriticalIssues: 2 }))).toEqual([
      "criticalIssueOpen",
    ]);
  });

  it("skips lines with nothing to handle and fails a fully voided order", () => {
    const service = { ...line, id: "line-2", physical: false, qaVerifiedQuantity: 0 };
    const voided = { ...line, id: "line-3", voidedQuantity: 2, qaVerifiedQuantity: 0 };
    expect(
      evaluateGate(
        "itemsVerified",
        qaFirst({ lines: [{ ...line, qaVerifiedQuantity: 2 }, service, voided] }),
      ),
    ).toEqual([]);
    expect(keys("itemsVerified", qaFirst({ lines: [voided] }))).toEqual([
      "errors.workflow.allVoided",
    ]);
  });
});

describe('freightBooked gate (SPEC-freight "Picked up")', () => {
  const booked = { status: "BOOKED" as const, requoteNeeded: false, complete: true };
  const ready = (freightBooking: GateSnapshot["freightBooking"]) =>
    snapshot({ status: "READY", freightBooking });

  it("passes when the booking is BOOKED with carrier, cost and BOL", () => {
    expect(evaluateGate("freightBooked", ready(booked))).toEqual([]);
  });

  it("fails while the order needs a quote, or has no booking", () => {
    expect(keys("freightBooked", ready({ ...booked, status: "NEEDS_QUOTE" }))).toEqual([
      "freightNotBooked",
    ]);
    expect(keys("freightBooked", ready(null))).toEqual(["freightNotBooked"]);
    expect(keys("freightBooked", ready({ ...booked, complete: false }))).toEqual([
      "freightNotBooked",
    ]);
  });

  it("fails while a re-quote is needed", () => {
    const requote = { status: "NEEDS_QUOTE" as const, requoteNeeded: true, complete: true };
    expect(keys("freightBooked", ready(requote))).toEqual(["freightRequoteNeeded"]);
    // A booked row still flagged is refused too: the flag alone blocks pickup.
    expect(keys("freightBooked", ready({ ...booked, requoteNeeded: true }))).toEqual([
      "freightRequoteNeeded",
    ]);
  });

  it("fails an order that isn't Ready", () => {
    expect(keys("freightBooked", snapshot({ status: "QA", freightBooking: booked }))).toEqual([
      "notReady",
    ]);
  });
});
