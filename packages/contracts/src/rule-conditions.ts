import { z } from "zod";

// Conditions shared by priority rules and zone rules, so the two kinds of rule can't drift apart.
// Core evaluates them in `workflow/conditions.ts`.

const RuleText = z.string().trim().min(1).max(200);

/**
 * Any line has this SKU (exact), this name (case-insensitive exact, e.g. the Rush Order product),
 * or a name containing this text (case-insensitive, e.g. "Drum" for every drum variation).
 */
export const LineItemCondition = z.object({
  type: z.literal("lineItem"),
  match: z.enum(["sku", "name", "nameContains"]),
  value: RuleText,
});
export type LineItemCondition = z.infer<typeof LineItemCondition>;

/** The shipping method contains this text, ignoring case. */
export const ShippingMethodCondition = z.object({
  type: z.literal("shippingMethod"),
  contains: RuleText,
});
export type ShippingMethodCondition = z.infer<typeof ShippingMethodCondition>;
