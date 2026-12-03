import type { ZoneRuleCondition } from "@woolrus/contracts";
import { matchesLineItem, matchesShippingMethod } from "../workflow/conditions";

// Zone rules (SPEC-zones "Placing orders"). Pure: `assign.ts` loads the order and rules.

/** One order line as rules see it. */
export type RuleLine = {
  sku: string | null;
  name: string;
  /** Ordered minus live voids. */
  activeQuantity: number;
  /** Worked on the floor (`isFloorLine`): item quantity and order weight count only these. */
  physical: boolean;
  /** The variation's stored weight, else the product's; null when neither has one. */
  unitWeightOz: number | null;
};

export type RuleOrder = { shippingMethod: string | null; lines: readonly RuleLine[] };

export type ZoneRuleInput = {
  id: string;
  zoneId: string;
  enabled: boolean;
  position: number;
  conditions: readonly ZoneRuleCondition[];
};

const OZ_PER_LB = 16;

function matchesCondition(condition: ZoneRuleCondition, order: RuleOrder): boolean {
  const active = order.lines.filter((line) => line.activeQuantity > 0);
  const floor = active.filter((line) => line.physical);
  switch (condition.type) {
    case "lineItem":
      return matchesLineItem(condition, active);
    case "shippingMethod":
      return matchesShippingMethod(condition, order.shippingMethod);
    case "itemQuantity":
      return floor.reduce((sum, line) => sum + line.activeQuantity, 0) >= condition.min;
    case "orderWeight": {
      const oz = floor.reduce(
        (sum, line) => sum + line.activeQuantity * (line.unitWeightOz ?? 0),
        0,
      );
      return oz >= condition.minLb * OZ_PER_LB;
    }
  }
}

/** Every condition must match. */
export function matchesZoneRule(
  conditions: readonly ZoneRuleCondition[],
  order: RuleOrder,
): boolean {
  return conditions.every((condition) => matchesCondition(condition, order));
}

/**
 * The first enabled rule, in `position` order, whose conditions all match; null means the order
 * gets the default zone.
 */
export function placeOrder(
  order: RuleOrder,
  rules: readonly ZoneRuleInput[],
): { ruleId: string; zoneId: string } | null {
  const ordered = [...rules].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const rule = ordered.find((r) => r.enabled && matchesZoneRule(r.conditions, order));
  return rule ? { ruleId: rule.id, zoneId: rule.zoneId } : null;
}
