import type { LineItemCondition, ShippingMethodCondition } from "@woolrus/contracts";

// The matchers priority rules and zone rules share (SPEC-zones "Placing orders"). Pure.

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
