import { ReturnStatus } from "@woolrus/contracts";
import { describe, expect, it } from "vitest";
import { assertReturnTransition, returnTransitions } from "./machine";

// SPEC-returns "Status": the whole table, so a change to it is a change to this test.
const table: Record<ReturnStatus, ReturnStatus[]> = {
  APPROVED: ["LABEL_SENT", "RECEIVED", "INSPECTED", "CLOSED", "REJECTED"],
  LABEL_SENT: ["RECEIVED", "INSPECTED", "CLOSED", "REJECTED"],
  RECEIVED: ["INSPECTED"],
  INSPECTED: ["CLOSED", "REJECTED"],
  UNANNOUNCED: ["CLOSED", "REJECTED"],
  CLOSED: [],
  REJECTED: [],
};

describe("returnTransitions", () => {
  it("allows exactly the spec's moves", () => {
    for (const from of ReturnStatus.options) {
      expect(returnTransitions(from), from).toEqual(table[from]);
    }
  });

  it("refuses every other move with illegalTransition", () => {
    for (const from of ReturnStatus.options) {
      for (const to of ReturnStatus.options) {
        const move = () => assertReturnTransition(from, to);
        if (table[from].includes(to)) expect(move).not.toThrow();
        else
          expect(move, `${from} → ${to}`).toThrow(
            expect.objectContaining({ messageKey: "errors.returns.illegalTransition" }),
          );
      }
    }
  });
});
