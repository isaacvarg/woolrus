import type { ReturnStatus } from "@woolrus/contracts";
import { AppError } from "../errors";

// SPEC-returns "Status". The one place that decides which moves a return may make: every service
// calls `assertReturnTransition` before it writes a new status.

const moves: Readonly<Record<ReturnStatus, readonly ReturnStatus[]>> = {
  // Refund without return closes it; cancel rejects it.
  APPROVED: ["LABEL_SENT", "RECEIVED", "INSPECTED", "CLOSED", "REJECTED"],
  LABEL_SENT: ["RECEIVED", "INSPECTED", "CLOSED", "REJECTED"],
  RECEIVED: ["INSPECTED"],
  INSPECTED: ["CLOSED", "REJECTED"],
  // Inspected when the receiver creates it; waits for an admin like INSPECTED.
  UNANNOUNCED: ["CLOSED", "REJECTED"],
  CLOSED: [],
  REJECTED: [],
};

/** The statuses a return in `from` may move to. */
export function returnTransitions(from: ReturnStatus): ReturnStatus[] {
  return [...moves[from]];
}

export function canMoveReturn(from: ReturnStatus, to: ReturnStatus): boolean {
  return moves[from].includes(to);
}

export function assertReturnTransition(from: ReturnStatus, to: ReturnStatus): void {
  if (!canMoveReturn(from, to)) {
    throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
      params: { from, to },
    });
  }
}
