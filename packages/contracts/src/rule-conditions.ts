import { z } from "zod";
import { Id } from "./base";

// Conditions shared by priority rules, zone rules and insert rules, so the kinds of rule can't drift
// apart. Each rule composes its own union from these. Core evaluates them in `workflow/conditions.ts`.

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

/** The active units across floor lines total at least this many. */
export const ItemQuantityCondition = z.object({
  type: z.literal("itemQuantity"),
  min: z.int().min(1).max(100_000),
});
export type ItemQuantityCondition = z.infer<typeof ItemQuantityCondition>;

/** The floor lines weigh at least this many pounds, from stored product weights (none counts as 0). */
export const OrderWeightCondition = z.object({
  type: z.literal("orderWeight"),
  minLb: z.number().positive().max(100_000),
});
export type OrderWeightCondition = z.infer<typeof OrderWeightCondition>;

/** Up to $1,000,000, in cents: well past any real order, and far inside `Order.totalCents`'s Int. */
const Cents = z.int().min(0).max(100_000_000);

/** The store's order total is at least `minCents`, and at most `maxCents` when set (both inclusive). */
export const OrderTotalCondition = z
  .object({
    type: z.literal("orderTotal"),
    minCents: Cents,
    maxCents: Cents.optional(),
  })
  .refine((c) => c.maxCents === undefined || c.maxCents >= c.minCents, {
    message: "errors.field.invalid",
    path: ["maxCents"],
  });
export type OrderTotalCondition = z.infer<typeof OrderTotalCondition>;

/** An ISO 3166-1 alpha-2 code, upper-cased (the shape, not checked against the list). */
const CountryCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, "errors.field.country");

/** The ship-to country is one of these; with `not`, it's none of them. No country never matches. */
export const ShipToCountryCondition = z.object({
  type: z.literal("shipToCountry"),
  countries: z.array(CountryCode).min(1).max(20),
  not: z.boolean().default(false),
});
export type ShipToCountryCondition = z.infer<typeof ShipToCountryCondition>;

/**
 * The order's zone is one of `zoneIds`, or its zone's shipping mode is (`freightMode: true`) or isn't
 * (`false`, "not freight") FREIGHT. Exactly one of the two. `not` inverts the match.
 */
export const ZoneCondition = z
  .object({
    type: z.literal("zone"),
    zoneIds: z.array(Id).min(1).max(20).optional(),
    freightMode: z.boolean().optional(),
    not: z.boolean().default(false),
  })
  .refine((c) => (c.zoneIds === undefined) !== (c.freightMode === undefined), {
    message: "errors.field.invalid",
    path: ["zoneIds"],
  });
export type ZoneCondition = z.infer<typeof ZoneCondition>;

/** The order is in this pick group, as the Pending queue sorts it (SPEC-picking A2). */
export const PickGroupCondition = z.object({
  type: z.literal("pickGroup"),
  pickGroupId: Id,
});
export type PickGroupCondition = z.infer<typeof PickGroupCondition>;
