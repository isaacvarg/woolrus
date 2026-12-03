import type {
  LineItemCondition,
  OrderTotalCondition,
  PickGroupCondition,
  ShippingMethodCondition,
  ShippingMode,
  ShipToCountryCondition,
  ZoneCondition,
} from "@woolrus/contracts";

// The matchers priority, zone and insert rules share (SPEC-zones "Placing orders", SPEC-inserts
// "Conditions"). Pure: each takes the one fact it reads, which the rule's caller loads.

export type ConditionItem = { sku: string | null; name: string };

/** `text` contains `part`, ignoring case. Pick group filters (SPEC-picking A2) share it too. */
export const containsIgnoringCase = (text: string, part: string) =>
  text.toLowerCase().includes(part.toLowerCase());

/** Any line has the exact SKU, the name ignoring case, or a name containing the text ignoring case. */
export function matchesLineItem(
  condition: LineItemCondition,
  items: readonly ConditionItem[],
): boolean {
  if (condition.match === "sku") return items.some((item) => item.sku === condition.value);
  if (condition.match === "nameContains") {
    return items.some((item) => containsIgnoringCase(item.name, condition.value));
  }
  const text = condition.value.toLowerCase();
  return items.some((item) => item.name.toLowerCase() === text);
}

/** The shipping method contains the text, ignoring case. No method never matches. */
export function matchesShippingMethod(
  condition: ShippingMethodCondition,
  shippingMethod: string | null,
): boolean {
  return shippingMethod ? containsIgnoringCase(shippingMethod, condition.contains) : false;
}

/** `Order.totalCents` is at least the minimum and, when set, at most the maximum. */
export function matchesOrderTotal(condition: OrderTotalCondition, totalCents: number): boolean {
  return (
    totalCents >= condition.minCents &&
    (condition.maxCents === undefined || totalCents <= condition.maxCents)
  );
}

/**
 * The ship-to country is (or, with `not`, isn't) listed, ignoring case. An order with no country
 * never matches either way: an unknown destination shouldn't count as "not Canada".
 */
export function matchesShipToCountry(
  condition: ShipToCountryCondition,
  country: string | null,
): boolean {
  const code = country?.trim().toUpperCase();
  if (!code) return false;
  return condition.countries.includes(code) !== condition.not;
}

/** The order's zone as zone conditions read it. */
export type ConditionZone = { id: string; shippingMode: ShippingMode };

/** The zone is (or isn't) listed, or its shipping mode is (or isn't) FREIGHT. */
export function matchesZone(condition: ZoneCondition, zone: ConditionZone): boolean {
  const hit =
    condition.zoneIds !== undefined
      ? condition.zoneIds.includes(zone.id)
      : (zone.shippingMode === "FREIGHT") === condition.freightMode;
  return hit !== condition.not;
}

/**
 * The order is in the named group. `pickGroupIds` is what picking's `pickGroupsOf` gives for the
 * order, so membership follows the Pending queue (first match, or every match with allowMultiple).
 */
export function matchesPickGroup(
  condition: PickGroupCondition,
  pickGroupIds: readonly string[],
): boolean {
  return pickGroupIds.includes(condition.pickGroupId);
}
