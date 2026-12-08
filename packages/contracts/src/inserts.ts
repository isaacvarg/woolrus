import { z } from "zod";
import { base, Id, IdempotencyKey, QueryBoolean } from "./base";
import { KitItem } from "./kits";
import { ExpectedVersion } from "./orders";
import {
  ItemQuantityCondition,
  LineItemCondition,
  OrderTotalCondition,
  OrderWeightCondition,
  PickGroupCondition,
  ShippingMethodCondition,
  ShipToCountryCondition,
  ZoneCondition,
} from "./rule-conditions";

// Insert rules (SPEC-inserts "Model", "API"): what Woolrus adds to orders the customer didn't buy,
// to which orders, and how many at most. Admin only (`insert.manage`). Archived and restored, never
// deleted. Nothing here touches WooCommerce.

/** The shared rule conditions plus order total, ship-to country, zone and pick group. */
export const InsertRuleCondition = z.discriminatedUnion("type", [
  LineItemCondition,
  ShippingMethodCondition,
  ItemQuantityCondition,
  OrderWeightCondition,
  OrderTotalCondition,
  ShipToCountryCondition,
  ZoneCondition,
  PickGroupCondition,
]);
export type InsertRuleCondition = z.infer<typeof InsertRuleCondition>;
export type InsertRuleConditionInput = z.input<typeof InsertRuleCondition>;

/** All must hold; none means every order. */
export const InsertRuleConditions = z.array(InsertRuleCondition).max(5);

/** What a rule adds: an active kit, or a product or one of its variations. */
export const InsertWhatInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kit"), kitId: Id }),
  z.object({
    kind: z.literal("product"),
    productId: Id,
    /** A variation of `productId`; null means the product itself. */
    variationId: Id.nullable().default(null),
  }),
]);
export type InsertWhatInput = z.input<typeof InsertWhatInput>;

export const InsertWhat = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kit"), kitId: Id, name: z.string(), archived: z.boolean() }),
  KitItem.extend({ kind: z.literal("product") }),
]);
export type InsertWhat = z.infer<typeof InsertWhat>;

/** Trimmed, 1–120 characters; unique among active rules ignoring case. */
export const InsertRuleName = z.string().trim().min(1).max(120);

const Cap = z.int().min(1).max(1_000_000).nullable().default(null);

const InsertRuleFieldsObject = z.object({
  name: InsertRuleName,
  enabled: z.boolean().default(true),
  what: InsertWhatInput,
  quantity: z.int().min(1).max(20).default(1),
  /** The first day's start and the last day's end, in the browser's time zone. Both inclusive. */
  startsAt: z.date().nullable().default(null),
  endsAt: z.date().nullable().default(null),
  conditions: InsertRuleConditions.default([]),
  chancePercent: z.int().min(1).max(100).default(100),
  firstOrderOnly: z.boolean().default(false),
  maxPer24h: Cap,
  maxPer7d: Cap,
  maxTotal: Cap,
  onlyInStock: z.boolean().default(false),
  /** Don't combine with other inserts. */
  exclusive: z.boolean().default(false),
  /** Declared on customs per unit, $0–$100. */
  customsValueCents: z.int().min(0).max(10_000).default(100),
});

const windowInOrder = (fields: { startsAt: Date | null; endsAt: Date | null }) =>
  fields.startsAt === null || fields.endsAt === null || fields.startsAt <= fields.endsAt;
const windowIssue = { message: "errors.field.dateRange", path: ["endsAt"] };

export const CreateInsertRuleInput = InsertRuleFieldsObject.extend({
  idempotencyKey: IdempotencyKey,
}).refine(windowInOrder, windowIssue);
export type CreateInsertRuleInput = z.input<typeof CreateInsertRuleInput>;

export const UpdateInsertRuleInput = InsertRuleFieldsObject.extend({
  id: Id,
  /** The rule's revision as the editor loaded it; any save since then refuses this one. */
  expectedRevision: ExpectedVersion,
}).refine(windowInOrder, windowIssue);
export type UpdateInsertRuleInput = z.input<typeof UpdateInsertRuleInput>;

export const InsertRule = z.object({
  id: Id,
  name: z.string(),
  enabled: z.boolean(),
  archived: z.boolean(),
  /** Goes up by one on every save; the editor sends it back as `expectedRevision`. */
  revision: z.int(),
  /** Evaluation order, ascending. */
  position: z.int(),
  what: InsertWhat,
  quantity: z.int(),
  startsAt: z.date().nullable(),
  endsAt: z.date().nullable(),
  conditions: z.array(InsertRuleCondition),
  chancePercent: z.int(),
  firstOrderOnly: z.boolean(),
  maxPer24h: z.int().nullable(),
  maxPer7d: z.int().nullable(),
  maxTotal: z.int().nullable(),
  onlyInStock: z.boolean(),
  exclusive: z.boolean(),
  customsValueCents: z.int(),
  /** Orders this rule added its insert to, in the last 7 days and in all. */
  added7d: z.int(),
  addedTotal: z.int(),
});
export type InsertRule = z.infer<typeof InsertRule>;

/**
 * What a save does to open orders (SPEC-inserts "UI"): the untouched open orders, with no decision
 * for the rule yet, that `inserts.evaluate` will decide it on. 0 when the save doesn't queue it.
 */
export const InsertSaveImpact = z.object({ willEvaluate: z.int() });
export type InsertSaveImpact = z.infer<typeof InsertSaveImpact>;

/** A saved rule, with its save's impact. */
export const SavedInsertRule = InsertRule.extend({ impact: InsertSaveImpact });
export type SavedInsertRule = z.infer<typeof SavedInsertRule>;

export const ListInsertRulesInput = z.object({ includeArchived: QueryBoolean.default(false) });
export type ListInsertRulesInput = z.input<typeof ListInsertRulesInput>;

/** Every active rule's id, in the new evaluation order. A list that doesn't match is a conflict. */
export const ReorderInsertRulesInput = z.object({
  ids: z
    .array(Id)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length, { message: "errors.field.invalid" }),
});
export type ReorderInsertRulesInput = z.input<typeof ReorderInsertRulesInput>;

const tags = ["Inserts"];

export const inserts = {
  list: base
    .route({ method: "GET", path: "/insert-rules", tags, summary: "List insert rules in order" })
    .input(ListInsertRulesInput)
    .output(z.array(InsertRule)),

  get: base
    .route({ method: "GET", path: "/insert-rules/{id}", tags, summary: "Get an insert rule" })
    .input(z.object({ id: Id }))
    .output(InsertRule),

  create: base
    .route({ method: "POST", path: "/insert-rules", tags, summary: "Create an insert rule" })
    .input(CreateInsertRuleInput)
    .output(SavedInsertRule),

  update: base
    .route({ method: "PATCH", path: "/insert-rules/{id}", tags, summary: "Edit an insert rule" })
    .input(UpdateInsertRuleInput)
    .output(SavedInsertRule),

  reorder: base
    .route({
      method: "POST",
      path: "/insert-rules/reorder",
      tags,
      summary: "Set the evaluation order of the active insert rules",
    })
    .input(ReorderInsertRulesInput)
    .output(z.array(InsertRule)),

  archive: base
    .route({
      method: "POST",
      path: "/insert-rules/{id}/archive",
      tags,
      summary: "Archive an insert rule",
    })
    .input(z.object({ id: Id }))
    .output(InsertRule),

  restore: base
    .route({
      method: "POST",
      path: "/insert-rules/{id}/restore",
      tags,
      summary: "Restore an archived insert rule, at the end of the order",
    })
    .input(z.object({ id: Id }))
    .output(SavedInsertRule),
};
