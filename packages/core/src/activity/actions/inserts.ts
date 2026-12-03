import { type ActivityRow, type Described, defineActions, field } from "./types";

// Inserts (SPEC-inserts "History"): what rules added, and each rule considered that didn't add.

/** "1 × Cinnamon 4 oz sample, 1 × Pumpkin 4 oz sample" for a kit insert; null for a product. */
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

/** "Added 1 × Autumn sample pack (…) by the rule Autumn samples". */
const insertAdd = (row: ActivityRow): Described => {
  const parts = components(row.after);
  return {
    params: {
      kind: parts === null ? "product" : "kit",
      rule: field(row.after, "ruleName"),
      quantity: field(row.after, "quantity"),
      name: field(row.after, "name"),
      components: parts,
    },
  };
};

/** "Inserts considered: Big orders didn't match". */
const insertDecision = (row: ActivityRow): Described => ({
  params: { rule: field(row.after, "ruleName"), outcome: field(row.after, "outcome") },
  target: null,
});

export const insertActions = defineActions({
  "orderItem.insertAdd": {
    category: "store",
    groups: false,
    system: "store-sync",
    describe: insertAdd,
  },
  "order.insertDecision": {
    category: "store",
    groups: false,
    system: "store-sync",
    describe: insertDecision,
  },
});
