import type { Prisma } from "@woolrus/db";
import { defineActions, field } from "./types";

// Combined orders (SPEC-combined-orders): combining and splitting write one entry on each member,
// naming the others ("Combined with #1240 by Ana: Same address").

/** The numbers listed under `key`, as "#1240, #1251". */
function numbers(json: Prisma.JsonValue, key = "combinedWith"): string {
  if (!json || typeof json !== "object" || Array.isArray(json)) return "";
  const list = (json as Record<string, Prisma.JsonValue>)[key];
  return Array.isArray(list) ? list.map((n) => `#${String(n)}`).join(", ") : "";
}

export const combineActions = defineActions({
  "order.combine": {
    category: "status",
    groups: false,
    describe: (row) => ({
      params: { numbers: numbers(row.after), reason: field(row.after, "reason") ?? "" },
    }),
  },
  // On the order that left: the orders it was combined with.
  "order.split": {
    category: "status",
    groups: false,
    describe: (row) => ({
      params: {
        numbers: numbers(row.after, "splitFrom"),
        reason: field(row.after, "reason") ?? "",
      },
    }),
  },
  // On each order still in it (or left alone): the orders that left.
  "order.memberSplit": {
    category: "status",
    groups: false,
    describe: (row) => ({
      params: {
        numbers: numbers(row.after, "splitFrom"),
        reason: field(row.after, "reason") ?? "",
      },
    }),
  },
});
