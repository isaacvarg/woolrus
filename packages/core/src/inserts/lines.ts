import type { OrderLineInsert } from "@woolrus/contracts";
import type { Prisma } from "@woolrus/db";
import { displayName, nameFields } from "../workflow/people";

// Inserted lines (SPEC-inserts "Model"): added by a rule or a person, never by the store. A kit
// insert's components point at the inserted sold-as line and carry no insert of their own.

/**
 * The order's own lines: neither inserted nor a component of an inserted line. Rule conditions
 * read only these, so one insert can't make an order match another rule (SPEC-inserts "Conditions").
 */
export const notInsertedWhere = {
  insertRuleId: null,
  insertedById: null,
  OR: [{ soldAsId: null }, { soldAs: { insertRuleId: null, insertedById: null } }],
} satisfies Prisma.OrderItemWhereInput;

/** Include with an order line to read `insertLineFields`. */
export const insertLineInclude = {
  insertRule: { select: { id: true, name: true } },
  insertedBy: { select: { id: true, ...nameFields } },
} satisfies Prisma.OrderItemInclude;

type InsertLineRow = {
  insertRuleId: string | null;
  insertedById: string | null;
  insertReason: string | null;
  insertRule: { id: string; name: string } | null;
  insertedBy: { id: string; name: string; email: string } | null;
};

/** The line DTO's `insert`: who added an inserted line, null on any other line. */
export function insertLineFields(line: InsertLineRow): { insert: OrderLineInsert | null } {
  if (line.insertRuleId === null && line.insertedById === null) return { insert: null };
  return {
    insert: {
      ruleId: line.insertRule?.id ?? null,
      ruleName: line.insertRule?.name ?? null,
      insertedBy: line.insertedBy && {
        id: line.insertedBy.id,
        name: displayName(line.insertedBy),
      },
      reason: line.insertReason,
    },
  };
}
