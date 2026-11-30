import { z } from "zod";
import { base, Id, IdempotencyKey, QueryBoolean } from "./base";
import { LineItemCondition, ShippingMethodCondition } from "./rule-conditions";

/** The order a zone's stages run in (SPEC-zones "Zone model"). Every zone picks first and QAs. */
export const StageOrder = z.enum(["PICK_PACK_QA", "PICK_QA_PACK"]);
export type StageOrder = z.infer<typeof StageOrder>;

/** Today's rates and labels, or freight booked outside Woolrus. */
export const ShippingMode = z.enum(["CARRIER_LABELS", "FREIGHT"]);
export type ShippingMode = z.infer<typeof ShippingMode>;

/** How an order got its zone. */
export const ZoneSource = z.enum(["DEFAULT", "RULE", "MANUAL"]);
export type ZoneSource = z.infer<typeof ZoneSource>;

/**
 * Carrier labels need QA after packing, because QA buys labels for packed packages. The database
 * refuses the same combination.
 */
export function isAllowedFlow(flow: { stageOrder: StageOrder; shippingMode: ShippingMode }) {
  return !(flow.stageOrder === "PICK_QA_PACK" && flow.shippingMode === "CARRIER_LABELS");
}

export const Zone = z.object({
  id: Id,
  name: z.string(),
  position: z.int(),
  stageOrder: StageOrder,
  shippingMode: ShippingMode,
  /** The built-in Standard zone: it can't be archived and its flow is fixed. */
  isDefault: z.boolean(),
  archived: z.boolean(),
  /** Orders not COMPLETED or CANCELLED. While any exist the flow can't change and archiving is refused. */
  openOrders: z.int(),
});
export type Zone = z.infer<typeof Zone>;

/** The zone an order is in, as the order page and All Orders show it. */
export const OrderZone = z.object({ id: Id, name: z.string(), source: ZoneSource });
export type OrderZone = z.infer<typeof OrderZone>;

const ZoneName = z.string().trim().min(1).max(60);

export const CreateZoneInput = z.object({
  idempotencyKey: IdempotencyKey,
  name: ZoneName,
  stageOrder: StageOrder,
  shippingMode: ShippingMode,
});
export type CreateZoneInput = z.infer<typeof CreateZoneInput>;

export const UpdateZoneInput = z.object({
  id: Id,
  name: ZoneName.optional(),
  stageOrder: StageOrder.optional(),
  shippingMode: ShippingMode.optional(),
});
export type UpdateZoneInput = z.infer<typeof UpdateZoneInput>;

/** Every unarchived zone's id in the new order. A list that doesn't match is a conflict. */
export const ReorderZonesInput = z.object({
  ids: z
    .array(Id)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, { message: "errors.field.invalid" }),
});
export type ReorderZonesInput = z.infer<typeof ReorderZonesInput>;

const tags = ["Zones"];

// Admin only (zone.manage). Zones are never deleted; archived ones keep their history.
export const zones = {
  list: base
    .route({ method: "GET", path: "/zones", tags, summary: "List fulfillment zones" })
    .input(z.object({ includeArchived: QueryBoolean.default(false) }))
    .output(z.array(Zone)),

  create: base
    .route({ method: "POST", path: "/zones", tags, summary: "Create a zone" })
    .input(CreateZoneInput)
    .output(Zone),

  update: base
    .route({
      method: "PATCH",
      path: "/zones/{id}",
      tags,
      summary: "Rename a zone or change its flow (only while it has no open orders)",
    })
    .input(UpdateZoneInput)
    .output(Zone),

  archive: base
    .route({
      method: "POST",
      path: "/zones/{id}/archive",
      tags,
      summary: "Archive a zone with no open orders",
    })
    .input(z.object({ id: Id }))
    .output(Zone),

  reorder: base
    .route({ method: "POST", path: "/zones/reorder", tags, summary: "Reorder the zones list" })
    .input(ReorderZonesInput)
    .output(z.array(Zone)),
};

/**
 * What a zone rule checks (SPEC-zones "Placing orders"), stored in `ZoneRule.conditions`. Evaluated
 * by core's `placeOrder`. Line item and shipping method match the same way as priority rules.
 */
export const ZoneRuleCondition = z.discriminatedUnion("type", [
  LineItemCondition,
  ShippingMethodCondition,
  /** The active units across physical lines total at least this many. */
  z.object({ type: z.literal("itemQuantity"), min: z.int().min(1).max(100_000) }),
  /** The lines weigh at least this many pounds, from stored product weights (none counts as 0). */
  z.object({ type: z.literal("orderWeight"), minLb: z.number().positive().max(100_000) }),
]);
export type ZoneRuleCondition = z.infer<typeof ZoneRuleCondition>;

/** All of a rule's conditions must match. */
export const ZoneRuleConditions = z.array(ZoneRuleCondition).min(1).max(5);

/** Enabled rules are tried in `position` order; the first whose conditions all match places the order. */
export const ZoneRule = z.object({
  id: Id,
  name: z.string(),
  enabled: z.boolean(),
  position: z.int(),
  zoneId: Id,
  zoneName: z.string(),
  conditions: ZoneRuleConditions,
});
export type ZoneRule = z.infer<typeof ZoneRule>;

const ZoneRuleName = z.string().trim().min(1).max(80);

export const CreateZoneRuleInput = z.object({
  idempotencyKey: IdempotencyKey,
  name: ZoneRuleName,
  zoneId: Id,
  conditions: ZoneRuleConditions,
  enabled: z.boolean().default(true),
});
export type CreateZoneRuleInput = z.infer<typeof CreateZoneRuleInput>;

export const UpdateZoneRuleInput = z.object({
  id: Id,
  name: ZoneRuleName.optional(),
  zoneId: Id.optional(),
  conditions: ZoneRuleConditions.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateZoneRuleInput = z.infer<typeof UpdateZoneRuleInput>;

/** Every rule's id in the new order. A list that doesn't match the current rules is a conflict. */
export const ReorderZoneRulesInput = z.object({
  ids: z
    .array(Id)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length, { message: "errors.field.invalid" }),
});
export type ReorderZoneRulesInput = z.infer<typeof ReorderZoneRulesInput>;

/** Where one of the latest orders would land under today's rules, next to where it is. */
export const ZoneRuleTestRow = z.object({
  orderId: Id,
  number: z.string(),
  orderedAt: z.date(),
  currentZoneName: z.string(),
  zoneId: Id,
  zoneName: z.string(),
  /** The matching rule, or null when no rule matches and the order would get the default zone. */
  ruleId: Id.nullable(),
  ruleName: z.string().nullable(),
});
export type ZoneRuleTestRow = z.infer<typeof ZoneRuleTestRow>;

const ruleTags = ["Zone rules"];

// Admin only (zone.manage), audited. Rules place new orders at import only: editing them never
// moves an order that already exists.
export const zoneRules = {
  list: base
    .route({ method: "GET", path: "/zone-rules", tags: ruleTags, summary: "List zone rules" })
    .output(z.array(ZoneRule)),

  create: base
    .route({ method: "POST", path: "/zone-rules", tags: ruleTags, summary: "Create a zone rule" })
    .input(CreateZoneRuleInput)
    .output(ZoneRule),

  update: base
    .route({
      method: "PATCH",
      path: "/zone-rules/{id}",
      tags: ruleTags,
      summary: "Edit, enable or disable a zone rule",
    })
    .input(UpdateZoneRuleInput)
    .output(ZoneRule),

  delete: base
    .route({
      method: "DELETE",
      path: "/zone-rules/{id}",
      tags: ruleTags,
      summary: "Delete a zone rule; returns the remaining rules",
    })
    .input(z.object({ id: Id }))
    .output(z.array(ZoneRule)),

  reorder: base
    .route({
      method: "POST",
      path: "/zone-rules/reorder",
      tags: ruleTags,
      summary: "Reorder the zone rules (first match wins)",
    })
    .input(ReorderZoneRulesInput)
    .output(z.array(ZoneRule)),

  test: base
    .route({
      method: "GET",
      path: "/zone-rules/test",
      tags: ruleTags,
      summary: "Which zone each of the 20 latest orders would get under today's rules",
    })
    .output(z.array(ZoneRuleTestRow)),
};
