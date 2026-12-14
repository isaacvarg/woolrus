import { describe, expect, it } from "vitest";
import { refundMarker, refundReason } from "../returns/refund";
import { externalRefundedCents, hasOwnRefundMarker, payloadRefunds } from "./own-refunds";

describe("own refunds", () => {
  it("recognises the marker returns appends to its refund reasons", () => {
    expect(hasOwnRefundMarker(refundReason("Wrong size", "R10234-1", 2))).toBe(true);
    expect(hasOwnRefundMarker(refundMarker("R10234-12", 1))).toBe(true);
    expect(hasOwnRefundMarker("Refunded by hand")).toBe(false);
    expect(hasOwnRefundMarker("Woolrus R10234-1/1")).toBe(false);
  });

  it("reads a payload's refunds and totals the ones that aren't ours", () => {
    const refunds = payloadRefunds({
      refunds: [
        { id: 7, reason: "Wrong size [Woolrus R1-1/1]", total: "-8.00" },
        { id: 9, reason: "Goodwill", total: "-2.50" },
        { id: 11, total: "-1.00" },
      ],
    });
    expect(refunds).toEqual([
      { id: 7, reason: "Wrong size [Woolrus R1-1/1]", cents: 800 },
      { id: 9, reason: "Goodwill", cents: 250 },
      { id: 11, reason: "", cents: 100 },
    ]);
    expect(externalRefundedCents(refunds, new Set([7, 11]))).toBe(250);
    expect(payloadRefunds(null)).toEqual([]);
  });
});
