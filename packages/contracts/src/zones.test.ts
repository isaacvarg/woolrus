import { describe, expect, it } from "vitest";
import { CreateZoneRuleInput, ZoneRuleCondition, ZoneRuleConditions } from "./zones";

describe("ZoneRuleCondition", () => {
  it("accepts the four condition types", () => {
    for (const condition of [
      { type: "lineItem", match: "sku", value: "PALLET-1" },
      { type: "shippingMethod", contains: "Freight" },
      { type: "itemQuantity", min: 24 },
      { type: "orderWeight", minLb: 150.5 },
    ]) {
      expect(ZoneRuleCondition.parse(condition)).toEqual(condition);
    }
  });

  it("refuses non-positive or fractional thresholds and unknown types", () => {
    expect(ZoneRuleCondition.safeParse({ type: "itemQuantity", min: 0 }).success).toBe(false);
    expect(ZoneRuleCondition.safeParse({ type: "itemQuantity", min: 1.5 }).success).toBe(false);
    expect(ZoneRuleCondition.safeParse({ type: "orderWeight", minLb: 0 }).success).toBe(false);
    expect(ZoneRuleCondition.safeParse({ type: "orderAge", minHours: 2 }).success).toBe(false);
  });
});

describe("ZoneRuleConditions", () => {
  const condition = { type: "itemQuantity", min: 1 } as const;

  it("needs one to five conditions", () => {
    expect(ZoneRuleConditions.safeParse([]).success).toBe(false);
    expect(ZoneRuleConditions.safeParse(Array(5).fill(condition)).success).toBe(true);
    expect(ZoneRuleConditions.safeParse(Array(6).fill(condition)).success).toBe(false);
  });

  it("starts new rules enabled", () => {
    const input = CreateZoneRuleInput.parse({
      idempotencyKey: "zone-rule-key-0001",
      name: " Freight ",
      zoneId: "0190f0d8-0000-7000-8000-000000000001",
      conditions: [condition],
    });
    expect(input).toMatchObject({ name: "Freight", enabled: true });
  });
});
