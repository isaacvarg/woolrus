import { describe, expect, it } from "vitest";
import { toFieldErrors } from "./base";
import { CreateInsertRuleInput, InsertRuleCondition, UpdateInsertRuleInput } from "./inserts";

// SPEC-inserts "Model": what the contract refuses before the service sees it (ticket #324).

const KIT = "0190a000-0000-7000-8000-0000000000a1";
const PRODUCT = "0190a000-0000-7000-8000-0000000000a2";
const valid = {
  idempotencyKey: "key-00000001",
  name: " Autumn samples ",
  what: { kind: "kit", kitId: KIT },
} as const;

function errors(input: unknown) {
  const result = CreateInsertRuleInput.safeParse(input);
  return result.success ? {} : toFieldErrors(result.error.issues);
}

describe("CreateInsertRuleInput", () => {
  it("trims the name and fills the defaults", () => {
    expect(CreateInsertRuleInput.parse(valid)).toEqual({
      ...valid,
      name: "Autumn samples",
      enabled: true,
      quantity: 1,
      startsAt: null,
      endsAt: null,
      conditions: [],
      chancePercent: 100,
      firstOrderOnly: false,
      maxPer24h: null,
      maxPer7d: null,
      maxTotal: null,
      onlyInStock: false,
      exclusive: false,
      customsValueCents: 100,
    });
  });

  it("takes a product, its variation defaulting to none", () => {
    const parsed = CreateInsertRuleInput.parse({
      ...valid,
      what: { kind: "product", productId: PRODUCT },
    });
    expect(parsed.what).toEqual({ kind: "product", productId: PRODUCT, variationId: null });
  });

  it("refuses something that is neither a kit nor a product", () => {
    expect(errors({ ...valid, what: { kind: "flyer" } })).toHaveProperty("what.kind");
    expect(errors({ ...valid, what: { kind: "kit" } })).toHaveProperty("what.kitId");
  });

  it("keeps quantity 1–20, chance 1–100, caps ≥ 1 and customs value $0–$100", () => {
    expect(errors({ ...valid, quantity: 0 })).toHaveProperty("quantity");
    expect(errors({ ...valid, quantity: 21 })).toHaveProperty("quantity");
    expect(errors({ ...valid, quantity: 20 })).toEqual({});
    expect(errors({ ...valid, chancePercent: 0 })).toHaveProperty("chancePercent");
    expect(errors({ ...valid, chancePercent: 101 })).toHaveProperty("chancePercent");
    expect(errors({ ...valid, maxPer24h: 0 })).toHaveProperty("maxPer24h");
    expect(errors({ ...valid, maxPer7d: 0 })).toHaveProperty("maxPer7d");
    expect(errors({ ...valid, maxTotal: 0 })).toHaveProperty("maxTotal");
    expect(errors({ ...valid, customsValueCents: -1 })).toHaveProperty("customsValueCents");
    expect(errors({ ...valid, customsValueCents: 10_001 })).toHaveProperty("customsValueCents");
    expect(errors({ ...valid, customsValueCents: 0 })).toEqual({});
  });

  it("needs a name of 1 to 120 characters", () => {
    expect(errors({ ...valid, name: "  " })).toHaveProperty("name");
    expect(errors({ ...valid, name: "x".repeat(121) })).toHaveProperty("name");
  });

  it("refuses a window that ends before it starts; one day is fine", () => {
    const day = new Date("2026-09-22T04:00:00Z");
    expect(
      errors({ ...valid, startsAt: day, endsAt: new Date("2026-09-21T04:00:00Z") }),
    ).toHaveProperty("endsAt", "errors.field.dateRange");
    expect(errors({ ...valid, startsAt: day, endsAt: day })).toEqual({});
    expect(errors({ ...valid, startsAt: day })).toEqual({});
  });

  it("allows 0 to 5 conditions", () => {
    const condition = { type: "orderTotal", minCents: 7500 };
    expect(errors({ ...valid, conditions: Array(5).fill(condition) })).toEqual({});
    expect(errors({ ...valid, conditions: Array(6).fill(condition) })).toHaveProperty("conditions");
  });
});

describe("UpdateInsertRuleInput", () => {
  it("needs the revision the editor loaded", () => {
    const update = { ...valid, id: KIT };
    expect(UpdateInsertRuleInput.safeParse(update).success).toBe(false);
    expect(UpdateInsertRuleInput.safeParse({ ...update, expectedRevision: 3 }).success).toBe(true);
  });

  it("checks the window too", () => {
    const result = UpdateInsertRuleInput.safeParse({
      ...valid,
      id: KIT,
      expectedRevision: 1,
      startsAt: new Date("2026-12-01"),
      endsAt: new Date("2026-11-01"),
    });
    expect(result.success).toBe(false);
  });
});

describe("InsertRuleCondition", () => {
  it("takes every kind, the shared ones and #323's", () => {
    const kinds = [
      { type: "lineItem", match: "sku", value: "BASE1700S" },
      { type: "shippingMethod", contains: "Freight" },
      { type: "itemQuantity", min: 2 },
      { type: "orderWeight", minLb: 10 },
      { type: "orderTotal", minCents: 7500 },
      { type: "shipToCountry", countries: ["ca"] },
      { type: "zone", freightMode: false },
      { type: "pickGroup", pickGroupId: KIT },
    ];
    for (const kind of kinds) expect(InsertRuleCondition.safeParse(kind).success).toBe(true);
  });

  it("keeps each kind's own checks", () => {
    expect(InsertRuleCondition.safeParse({ type: "itemQuantity", min: 0 }).success).toBe(false);
    expect(
      InsertRuleCondition.safeParse({ type: "orderTotal", minCents: 500, maxCents: 100 }).success,
    ).toBe(false);
    expect(InsertRuleCondition.safeParse({ type: "zone" }).success).toBe(false);
    expect(InsertRuleCondition.safeParse({ type: "orderAge", minHours: 1 }).success).toBe(false);
  });
});
