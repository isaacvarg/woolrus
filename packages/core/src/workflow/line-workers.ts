import type { LineWorker } from "@woolrus/contracts";
import { userRef } from "./people";

/** One record of someone's work on a line: a box line packed, or units QA verified. */
export type LineWork = {
  /** Null when the user was deleted. */
  user: Parameters<typeof userRef>[0] | null;
  /** Null when the work isn't done (QA not verified yet). */
  at: Date | null;
  quantity: number;
};

/**
 * Who did a stage's work on a line (#316): one entry per person, their units summed and their latest
 * time kept, oldest first. Work without a person or a time doesn't count.
 */
export function lineWorkers(work: readonly LineWork[]): LineWorker[] {
  const byUser = new Map<string, LineWorker>();
  for (const { user, at, quantity } of work) {
    if (!user || !at) continue;
    const seen = byUser.get(user.id);
    if (seen) {
      seen.quantity += quantity;
      if (at > seen.at) seen.at = at;
    } else {
      byUser.set(user.id, { user: userRef(user), at, quantity });
    }
  }
  return [...byUser.values()].sort((a, b) => a.at.getTime() - b.at.getTime());
}
