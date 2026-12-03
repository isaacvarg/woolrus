import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  OrderTotalCondition,
  PickGroupCondition,
  ShipToCountryCondition,
  ZoneCondition,
} from "./rule-conditions";

const ZONE_A = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const ZONE_B = "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("OrderTotalCondition", () => {
  it("accepts a minimum alone, or a minimum and a maximum at or above it", () => {
    expect(OrderTotalCondition.parse({ type: "orderTotal", minCents: 0 })).toEqual({
      type: "orderTotal",
      minCents: 0,
    });
    for (const maxCents of [5000, 9999]) {
      expect(
        OrderTotalCondition.safeParse({ type: "orderTotal", minCents: 5000, maxCents }).success,
      ).toBe(true);
    }
  });

  it("refuses negative or fractional cents, and a maximum below the minimum", () => {
    for (const condition of [
      { type: "orderTotal", minCents: -1 },
      { type: "orderTotal", minCents: 10.5 },
      { type: "orderTotal", minCents: 0, maxCents: -1 },
      { type: "orderTotal", minCents: 5000, maxCents: 4999 },
    ]) {
      expect(OrderTotalCondition.safeParse(condition).success).toBe(false);
    }
  });
});

describe("ShipToCountryCondition", () => {
  it("takes 1–20 two-letter codes, upper-cased, and defaults `not` to false", () => {
    expect(
      ShipToCountryCondition.parse({ type: "shipToCountry", countries: [" ca", "MX"] }),
    ).toEqual({ type: "shipToCountry", countries: ["CA", "MX"], not: false });
    const twenty = Array.from({ length: 20 }, () => "US");
    expect(
      ShipToCountryCondition.safeParse({ type: "shipToCountry", countries: twenty, not: true })
        .success,
    ).toBe(true);
  });

  it("refuses no countries, more than 20, and anything that isn't an ISO code", () => {
    for (const countries of [[], Array.from({ length: 21 }, () => "US"), ["USA"], ["U1"], [""]]) {
      expect(ShipToCountryCondition.safeParse({ type: "shipToCountry", countries }).success).toBe(
        false,
      );
    }
  });
});

describe("ZoneCondition", () => {
  it("takes 1–20 zone ids, or a freight mode", () => {
    expect(ZoneCondition.parse({ type: "zone", zoneIds: [ZONE_A, ZONE_B] })).toEqual({
      type: "zone",
      zoneIds: [ZONE_A, ZONE_B],
      not: false,
    });
    expect(ZoneCondition.parse({ type: "zone", freightMode: false })).toEqual({
      type: "zone",
      freightMode: false,
      not: false,
    });
    expect(
      ZoneCondition.safeParse({ type: "zone", zoneIds: Array(20).fill(ZONE_A), not: true }).success,
    ).toBe(true);
  });

  it("refuses neither or both, no zones, more than 20, and ids that aren't uuids", () => {
    for (const condition of [
      { type: "zone" },
      { type: "zone", zoneIds: [ZONE_A], freightMode: true },
      { type: "zone", zoneIds: [] },
      { type: "zone", zoneIds: Array(21).fill(ZONE_A) },
      { type: "zone", zoneIds: ["standard"] },
    ]) {
      expect(ZoneCondition.safeParse(condition).success).toBe(false);
    }
  });
});

describe("PickGroupCondition", () => {
  it("takes one pick group id", () => {
    expect(PickGroupCondition.parse({ type: "pickGroup", pickGroupId: ZONE_A })).toEqual({
      type: "pickGroup",
      pickGroupId: ZONE_A,
    });
    expect(PickGroupCondition.safeParse({ type: "pickGroup", pickGroupId: "x" }).success).toBe(
      false,
    );
  });
});

describe("composing", () => {
  it("fits a discriminated union, keeping each kind's refinements", () => {
    const Condition = z.discriminatedUnion("type", [
      OrderTotalCondition,
      ShipToCountryCondition,
      ZoneCondition,
      PickGroupCondition,
    ]);
    expect(Condition.parse({ type: "zone", freightMode: false })).toEqual({
      type: "zone",
      freightMode: false,
      not: false,
    });
    expect(Condition.safeParse({ type: "zone" }).success).toBe(false);
    expect(Condition.safeParse({ type: "orderTotal", minCents: 2, maxCents: 1 }).success).toBe(
      false,
    );
  });
});
