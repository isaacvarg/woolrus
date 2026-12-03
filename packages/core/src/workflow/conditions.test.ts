import type { ShipToCountryCondition, ZoneCondition } from "@woolrus/contracts";
import { describe, expect, it } from "vitest";
import {
  matchesLineItem,
  matchesOrderTotal,
  matchesPickGroup,
  matchesShippingMethod,
  matchesShipToCountry,
  matchesZone,
} from "./conditions";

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

describe("matchesOrderTotal", () => {
  it("matches a total at or above the minimum", () => {
    const condition = { type: "orderTotal", minCents: 5000 } as const;
    expect(matchesOrderTotal(condition, 5000)).toBe(true);
    expect(matchesOrderTotal(condition, 1_000_000)).toBe(true);
    expect(matchesOrderTotal(condition, 4999)).toBe(false);
  });

  it("caps at the maximum, inclusive", () => {
    const condition = { type: "orderTotal", minCents: 5000, maxCents: 10000 } as const;
    expect(matchesOrderTotal(condition, 10000)).toBe(true);
    expect(matchesOrderTotal(condition, 10001)).toBe(false);
  });
});

describe("matchesShipToCountry", () => {
  const listed: ShipToCountryCondition = {
    type: "shipToCountry",
    countries: ["CA", "MX"],
    not: false,
  };
  const notListed: ShipToCountryCondition = { ...listed, not: true };

  it("matches a listed country, ignoring case", () => {
    expect(matchesShipToCountry(listed, "CA")).toBe(true);
    expect(matchesShipToCountry(listed, "mx")).toBe(true);
    expect(matchesShipToCountry(listed, "US")).toBe(false);
  });

  it("with not, matches a country that isn't listed", () => {
    expect(matchesShipToCountry(notListed, "US")).toBe(true);
    expect(matchesShipToCountry(notListed, "CA")).toBe(false);
  });

  it("never matches an order without a ship-to country, either way", () => {
    for (const country of [null, "", "  "]) {
      expect(matchesShipToCountry(listed, country)).toBe(false);
      expect(matchesShipToCountry(notListed, country)).toBe(false);
    }
  });
});

describe("matchesZone", () => {
  const standard = { id: "zone-standard", shippingMode: "CARRIER_LABELS" } as const;
  const freight = { id: "zone-freight", shippingMode: "FREIGHT" } as const;

  it("matches an order in one of the listed zones", () => {
    const condition: ZoneCondition = {
      type: "zone",
      zoneIds: ["zone-freight", "zone-x"],
      not: false,
    };
    expect(matchesZone(condition, freight)).toBe(true);
    expect(matchesZone(condition, standard)).toBe(false);
  });

  it("with not, matches an order in none of them", () => {
    const condition: ZoneCondition = { type: "zone", zoneIds: ["zone-freight"], not: true };
    expect(matchesZone(condition, standard)).toBe(true);
    expect(matchesZone(condition, freight)).toBe(false);
  });

  it("reads freightMode from the zone's shipping mode: false is not freight", () => {
    const notFreight = { type: "zone", freightMode: false, not: false } as const;
    expect(matchesZone(notFreight, standard)).toBe(true);
    expect(matchesZone(notFreight, freight)).toBe(false);
    const isFreight = { type: "zone", freightMode: true, not: false } as const;
    expect(matchesZone(isFreight, freight)).toBe(true);
    expect(matchesZone(isFreight, standard)).toBe(false);
  });

  it("with not, inverts freightMode too", () => {
    const condition = { type: "zone", freightMode: true, not: true } as const;
    expect(matchesZone(condition, standard)).toBe(true);
    expect(matchesZone(condition, freight)).toBe(false);
  });
});

describe("matchesPickGroup", () => {
  const condition = { type: "pickGroup", pickGroupId: "group-soap" } as const;

  it("matches an order in the named group", () => {
    expect(matchesPickGroup(condition, ["group-candles", "group-soap"])).toBe(true);
  });

  it("doesn't match an order in other groups or none (the catch-all)", () => {
    expect(matchesPickGroup(condition, ["group-candles"])).toBe(false);
    expect(matchesPickGroup(condition, [])).toBe(false);
  });
});
