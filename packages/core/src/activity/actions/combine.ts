import type { Prisma } from "@woolrus/db";
import { defineActions, field } from "./types";

// Combined orders (SPEC-combined-orders): combining writes one entry on each member, naming the
// others ("Combined with #1240 by Ana: Same address").

/** The other members' numbers, as "#1240, #1251". */
function numbers(json: Prisma.JsonValue): string {
  if (!json || typeof json !== "object" || Array.isArray(json)) return "";
  const list = (json as Record<string, Prisma.JsonValue>).combinedWith;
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
});
