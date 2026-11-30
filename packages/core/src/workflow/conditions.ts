import type { LineItemCondition, ShippingMethodCondition } from "@woolrus/contracts";

// The matchers priority rules and zone rules share (SPEC-zones "Placing orders"). Pure.

export type ConditionItem = { sku: string | null; name: string };

/** Any line has the exact SKU, the name ignoring case, or a name containing the text ignoring case. */
export function matchesLineItem(
  condition: LineItemCondition,
  items: readonly ConditionItem[],
): boolean {
  if (condition.match === "sku") return items.some((item) => item.sku === condition.value);
  const text = condition.value.toLowerCase();
  if (condition.match === "nameContains") {
    return items.some((item) => item.name.toLowerCase().includes(text));
  }
  return items.some((item) => item.name.toLowerCase() === text);
}

/** The shipping method contains the text, ignoring case. No method never matches. */
export function matchesShippingMethod(
  condition: ShippingMethodCondition,
  shippingMethod: string | null,
): boolean {
  return shippingMethod?.toLowerCase().includes(condition.contains.toLowerCase()) ?? false;
}
