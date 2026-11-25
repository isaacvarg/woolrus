import { describe, expect, it } from "vitest";
import { queuesFor, zonePath } from "./queues";

// SPEC-zones "Queues and UI": the nav lists the current zone's stages in that zone's stage order,
// and zones whose shipping mode is freight show no Ready entry.

const stages = (zone: Parameters<typeof queuesFor>[0]) => queuesFor(zone).map((q) => q.stage);

describe("queuesFor", () => {
  it("lists Standard's queues as today", () => {
    expect(stages({ stageOrder: "PICK_PACK_QA", shippingMode: "CARRIER_LABELS" })).toEqual([
      "PENDING",
      "PICKING",
      "PACKING",
      "QA",
      "READY",
      "ON_HOLD",
    ]);
  });

  it("puts QA before Packing, and drops Ready, in a pick → QA → pack freight zone", () => {
    expect(stages({ stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" })).toEqual([
      "PENDING",
      "PICKING",
      "QA",
      "PACKING",
      "ON_HOLD",
    ]);
  });

  it("drops Ready in a pick → pack → QA freight zone", () => {
    expect(stages({ stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" })).toEqual([
      "PENDING",
      "PICKING",
      "PACKING",
      "QA",
      "ON_HOLD",
    ]);
  });
});

describe("zonePath", () => {
  it("puts a floor path under the zone", () => {
    expect(zonePath("abc", "/queue/pending")).toBe("/z/abc/queue/pending");
  });
});
