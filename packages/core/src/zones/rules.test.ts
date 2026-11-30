import type { ZoneRuleCondition } from "@woolrus/contracts";
import { describe, expect, it } from "vitest";
import { matchesZoneRule, placeOrder, type RuleLine, type ZoneRuleInput } from "./rules";

const line = (patch: Partial<RuleLine> = {}): RuleLine => ({
  sku: "WIDGET",
  name: "Widget",
  activeQuantity: 1,
  physical: true,
  unitWeightOz: 16,
  ...patch,
});
const order = (lines: RuleLine[], shippingMethod: string | null = "UPS Ground") => ({
  shippingMethod,
  lines,
});
const matches = (condition: ZoneRuleCondition, o = order([line()])) =>
  matchesZoneRule([condition], o);

describe("zone rule conditions", () => {
  it("lineItem: an active line with the exact SKU, the name, or part of the name", () => {
    expect(matches({ type: "lineItem", match: "sku", value: "WIDGET" })).toBe(true);
    expect(matches({ type: "lineItem", match: "sku", value: "widget" })).toBe(false);
    expect(matches({ type: "lineItem", match: "name", value: "wIDGET" })).toBe(true);
    expect(matches({ type: "lineItem", match: "nameContains", value: "idg" })).toBe(true);
    expect(matches({ type: "lineItem", match: "nameContains", value: "gadget" })).toBe(false);
    const voided = order([line({ activeQuantity: 0 })]);
    expect(matches({ type: "lineItem", match: "sku", value: "WIDGET" }, voided)).toBe(false);
    expect(matches({ type: "lineItem", match: "nameContains", value: "widget" }, voided)).toBe(
      false,
    );
  });

  it("shippingMethod: the method contains the text, ignoring case", () => {
    const freight = order([line()], "LTL Freight");
    expect(matches({ type: "shippingMethod", contains: "freight" }, freight)).toBe(true);
    expect(matches({ type: "shippingMethod", contains: "freight" })).toBe(false);
    expect(matches({ type: "shippingMethod", contains: "x" }, order([line()], null))).toBe(false);
  });

  it("itemQuantity: active units of physical lines reach N", () => {
    const o = order([
      line({ activeQuantity: 3 }),
      line({ activeQuantity: 1 }),
      line({ activeQuantity: 10, physical: false }),
    ]);
    expect(matches({ type: "itemQuantity", min: 4 }, o)).toBe(true);
    expect(matches({ type: "itemQuantity", min: 5 }, o)).toBe(false);
  });

  it("orderWeight: stored weights times active units reach X lb; no weight counts as 0", () => {
    const o = order([
      line({ activeQuantity: 2, unitWeightOz: 40 }),
      line({ activeQuantity: 5, unitWeightOz: null }),
      line({ activeQuantity: 0, unitWeightOz: 1000 }),
    ]);
    expect(matches({ type: "orderWeight", minLb: 5 }, o)).toBe(true);
    expect(matches({ type: "orderWeight", minLb: 5.01 }, o)).toBe(false);
  });

  it("all conditions of a rule must match", () => {
    const heavyFreight = order([line({ activeQuantity: 200 })], "LTL Freight");
    const conditions: ZoneRuleCondition[] = [
      { type: "shippingMethod", contains: "Freight" },
      { type: "orderWeight", minLb: 150 },
    ];
    expect(matchesZoneRule(conditions, heavyFreight)).toBe(true);
    expect(matchesZoneRule(conditions, order([line({ activeQuantity: 200 })]))).toBe(false);
    expect(matchesZoneRule(conditions, order([line()], "LTL Freight"))).toBe(false);
  });
});

describe("placeOrder", () => {
  const rule = (id: string, zoneId: string, patch: Partial<ZoneRuleInput> = {}): ZoneRuleInput => ({
    id,
    zoneId,
    enabled: true,
    position: 0,
    conditions: [{ type: "itemQuantity", min: 1 }],
    ...patch,
  });
  const o = order([line()]);

  it("takes the first matching rule in position order", () => {
    const rules = [
      rule("late", "zone-b", { position: 2 }),
      rule("never", "zone-c", { position: 0, conditions: [{ type: "itemQuantity", min: 99 }] }),
      rule("first", "zone-a", { position: 1 }),
    ];
    expect(placeOrder(o, rules)).toEqual({ ruleId: "first", zoneId: "zone-a" });
  });

  it("skips disabled rules", () => {
    const rules = [
      rule("off", "zone-a", { enabled: false }),
      rule("on", "zone-b", { position: 1 }),
    ];
    expect(placeOrder(o, rules)).toEqual({ ruleId: "on", zoneId: "zone-b" });
  });

  it("returns null when nothing matches, so the order gets the default zone", () => {
    expect(placeOrder(o, [])).toBeNull();
    expect(placeOrder(o, [rule("off", "zone-a", { enabled: false })])).toBeNull();
  });
});
