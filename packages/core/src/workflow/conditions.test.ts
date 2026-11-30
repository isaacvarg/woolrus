import { describe, expect, it } from "vitest";
import { matchesLineItem, matchesShippingMethod } from "./conditions";

const items = [
  { sku: "RUSH-1", name: "Rush Order" },
  { sku: null, name: "Gift Wrap" },
];

describe("matchesLineItem", () => {
  it("matches an exact SKU only", () => {
    expect(matchesLineItem({ type: "lineItem", match: "sku", value: "RUSH-1" }, items)).toBe(true);
    expect(matchesLineItem({ type: "lineItem", match: "sku", value: "rush-1" }, items)).toBe(false);
  });

  it("matches a name ignoring case, but not part of it", () => {
    expect(matchesLineItem({ type: "lineItem", match: "name", value: "gift wrap" }, items)).toBe(
      true,
    );
    expect(matchesLineItem({ type: "lineItem", match: "name", value: "Gift" }, items)).toBe(false);
  });

  it("matches part of a name ignoring case with nameContains", () => {
    const drums = [
      { sku: "BASE1630D", name: "Creamy Milk Face & Body Wash Base | 55 Gallon Drum" },
    ];
    const contains = (value: string) =>
      matchesLineItem({ type: "lineItem", match: "nameContains", value }, drums);
    expect(contains("drum")).toBe(true);
    expect(contains("Gallon Drum")).toBe(true);
    expect(contains("Pail")).toBe(false);
  });
});

describe("matchesShippingMethod", () => {
  const condition = { type: "shippingMethod", contains: "freight" } as const;

  it("matches text contained in the method, ignoring case", () => {
    expect(matchesShippingMethod(condition, "LTL Freight (pallet)")).toBe(true);
    expect(matchesShippingMethod(condition, "UPS Ground")).toBe(false);
  });

  it("never matches an order without a method", () => {
    expect(matchesShippingMethod(condition, null)).toBe(false);
  });
});
