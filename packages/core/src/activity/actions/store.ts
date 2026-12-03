import type { ActivityRow, DescribeContext, Described } from "./types";
import { defineActions, field } from "./types";

// Store: imports, changes made in WooCommerce, and PII removal (SPEC-order-activity "Action registry").

/** A kit resolution's component lines: "8 × Gallon, 2 × Lid". */
function components(json: ActivityRow["after"]): string | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const list = Array.isArray(json.components) ? json.components : [];
  const parts = list.flatMap((c) => {
    const quantity = field(c, "quantity");
    const name = field(c, "name");
    return quantity === null || name === null ? [] : [`${quantity} × ${name}`];
  });
  return parts.length > 0 ? parts.join(", ") : null;
}

/** "Resolved 2 × 4 Pack into 8 × Gallon" (SPEC-kits "History"); no kit reads as a plain line. */
const kitResolve = (row: ActivityRow, ctx: DescribeContext): Described => ({
  params: {
    line: ctx.lineName(row.entityId) ?? null,
    resolved: field(row.after, "kitId") === null ? "none" : "kit",
    quantity: field(row.after, "quantity"),
    kit: field(row.after, "kitName"),
    components: components(row.after),
  },
});

/**
 * "Changed 4 Pack to Ship as sold: reason" (SPEC-kits "History"): an Admin's correction, or its
 * reset to the kit rules (`to: "auto"`, no reason).
 */
const kitChange = (row: ActivityRow, ctx: DescribeContext): Described => {
  const reason = field(row.after, "reason");
  return {
    params: {
      line: ctx.lineName(row.entityId) ?? null,
      change: reason === null ? "auto" : field(row.after, "kitId") === null ? "none" : "kit",
      kit: field(row.after, "kitName"),
      reason,
    },
  };
};

export const storeActions = defineActions({
  /** Shown by the import's stage event (`stage.import`). */
  "order.import": { category: "store", groups: false, hidden: true, system: "store-sync" },
  "order.externalChange.flagged": { category: "store", groups: false, system: "store-sync" },
  "order.externalChange.applied": { category: "store", groups: false, system: "store-sync" },
  "order.externalChange.cleared": { category: "store", groups: false, system: "store-sync" },
  "order.externalChange.dismissed": { category: "store", groups: false },
  "orderItem.kitResolve": {
    category: "store",
    groups: false,
    system: "store-sync",
    describe: kitResolve,
  },
  "orderItem.kitChange": { category: "store", groups: false, describe: kitChange },
  "pii.anonymize": { category: "store", groups: false, system: "operations" },
});
