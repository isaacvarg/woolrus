import { describe, expect, it } from "vitest";
import type { ProviderId } from "../adapters/shipping/provider";
import { choosePlan, listPlans, type PlanPackage, type PlanRateSet } from "./plans";

// The cheapest-grouping rule, driven with hand-built rate sets: pure, no database.

type Rate = {
  amountCents: number;
  deliveryDays?: number | null;
  provider: ProviderId;
  serviceName: string;
  carrierId: string;
  serviceCode: string;
};

const none = new Set<ProviderId>();
const bridgeQuoteOnly = new Set<ProviderId>(["BRIDGE_SOURCE"]);

function rate(amountCents: number, over: Partial<Rate> = {}): Rate {
  return {
    amountCents,
    deliveryDays: 3,
    provider: "SHIPSTATION",
    serviceName: "Ground",
    carrierId: "se-1",
    serviceCode: "ground",
    ...over,
  };
}

function packages(n: number, shape?: (i: number) => string): PlanPackage[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`,
    number: i + 1,
    ...(shape ? { shape: shape(i + 1) } : {}),
  }));
}

/** Every non-empty subset of `pkgs` as a rate set, priced by `price` (null: no rate). */
function allSets(
  pkgs: PlanPackage[],
  price: (numbers: number[]) => number | Rate[] | null,
): PlanRateSet<Rate>[] {
  const sets: PlanRateSet<Rate>[] = [];
  for (let mask = 1; mask < 1 << pkgs.length; mask++) {
    const members = pkgs.filter((_, i) => mask & (1 << i));
    const numbers = members.map((p) => p.number);
    const p = price(numbers);
    const rates = p === null ? [] : typeof p === "number" ? [rate(p)] : p;
    sets.push({
      id: `s${numbers.join("+")}`,
      key: numbers.join("+"),
      packageIds: members.map((m) => m.id),
      rates,
    });
  }
  return sets;
}

/** A per-shipment surcharge of 500 plus 1000 per box: grouping saves 500 per merged shipment. */
const surcharge = (numbers: number[]) => 500 + 1000 * numbers.length;
/** Every shipment costs the same, whatever its size. */
const flat = () => 1000;

const keys = (plan: { shipments: { set: { key: string } }[] } | undefined) =>
  plan?.shipments.map((s) => s.set.key).join(" · ");

describe("listPlans", () => {
  it.each([
    [1, 1],
    [2, 2],
    [3, 5],
    [4, 15],
    [5, 52],
    [6, 203],
  ])("lists every partition of %i packages (%i plans)", (n, bell) => {
    const pkgs = packages(n);
    const plans = listPlans(pkgs, allSets(pkgs, surcharge), none);
    expect(plans).toHaveLength(bell);
    expect(new Set(plans.map(keys)).size).toBe(bell);
  });

  it("lists plans cheapest first, the one-shipment plan before one per box", () => {
    const pkgs = packages(3);
    const plans = listPlans(pkgs, allSets(pkgs, surcharge), none);
    const totals = plans.map((p) => p.totalCents);
    expect(totals).toEqual([...totals].sort((a, b) => a - b));
    expect(keys(plans[0])).toBe("1+2+3");
    expect(keys(plans.at(-1))).toBe("1 · 2 · 3");
  });

  it("lists plans that differ only by which identical box goes where once", () => {
    // Three identical boxes: {3}, {2,1}, {1,1,1} instead of five partitions.
    const pkgs = packages(3, () => "10x8x4@16");
    const plans = listPlans(pkgs, allSets(pkgs, surcharge), none);
    expect(plans.map(keys)).toEqual(["1+2+3", "1+2 · 3", "1 · 2 · 3"]);
  });

  it("dedupes per shape when shapes repeat among different ones", () => {
    // Boxes 1 and 2 alike, 3 different: partitions of the multiset {a,a,b}: 4, not 5.
    const pkgs = packages(3, (i) => (i < 3 ? "a" : "b"));
    const plans = listPlans(pkgs, allSets(pkgs, surcharge), none);
    expect(plans).toHaveLength(4);
    expect(plans.map(keys)).toContain("1+3 · 2");
    expect(plans.map(keys)).not.toContain("2+3 · 1");
  });

  it("doesn't treat alike boxes as one when their own quotes differ", () => {
    // Boxes 1 and 2 alike, 3 different. Box 2's own quote timed out; the groups came back.
    const pkgs = packages(3, (i) => (i < 3 ? "a" : "b"));
    const prices: Record<string, number | null> = {
      "1": 1000,
      "2": null,
      "3": 2000,
      "1+2": 4000,
      "1+3": 1500,
      "2+3": 1500,
      "1+2+3": 4000,
    };
    const sets = allSets(pkgs, (n) => prices[n.join("+")] ?? null);

    const { cheapest } = choosePlan(pkgs, sets, none);

    // 2+3 · 1 = 2500 beats 1+2+3 and 1+2 · 3 (4000); it needs box 1's own quote, which box 2 lacks.
    expect(cheapest && keys(cheapest)).toBe("1 · 2+3");
    expect(cheapest?.totalCents).toBe(2500);
  });

  it("picks the alike box whose own quote is cheaper", () => {
    const pkgs = packages(3, (i) => (i < 3 ? "a" : "b"));
    const prices: Record<string, number> = {
      "1": 1200,
      "2": 1000,
      "3": 2000,
      "1+2": 4000,
      "1+3": 1500,
      "2+3": 1500,
      "1+2+3": 4000,
    };
    const sets = allSets(pkgs, (n) => prices[n.join("+")] ?? null);

    const { cheapest } = choosePlan(pkgs, sets, none);

    expect(cheapest && keys(cheapest)).toBe("1+3 · 2");
    expect(cheapest?.totalCents).toBe(2500);
  });

  it("lists every plan up to 8 packages", () => {
    const pkgs = packages(8);
    expect(listPlans(pkgs, allSets(pkgs, surcharge), none)).toHaveLength(4140);
  });

  it("caps the list above 8 packages at the 50 cheapest plus one per box", () => {
    const pkgs = packages(9);
    const plans = listPlans(pkgs, allSets(pkgs, surcharge), none);
    expect(plans).toHaveLength(51);
    expect(keys(plans[0])).toBe("1+2+3+4+5+6+7+8+9");
    expect(keys(plans.at(-1))).toBe("1 · 2 · 3 · 4 · 5 · 6 · 7 · 8 · 9");
    const top = plans.slice(0, 50).map((p) => p.totalCents);
    expect(top).toEqual([...top].sort((a, b) => a - b));
    // Nothing left out is cheaper than the 50th.
    expect(top.at(-1)).toBeLessThanOrEqual(500 * 3 + 9000);
  });

  it("doesn't repeat one per box when it is among the 50 cheapest", () => {
    const pkgs = packages(9);
    // Groups cost more than their singles: one per box is cheapest.
    const plans = listPlans(
      pkgs,
      allSets(pkgs, (n) => 1000 * n.length + 100 * (n.length - 1)),
      none,
    );
    expect(plans).toHaveLength(50);
    expect(keys(plans[0])).toBe("1 · 2 · 3 · 4 · 5 · 6 · 7 · 8 · 9");
  });

  it("is empty without packages", () => {
    expect(listPlans([], [], none)).toEqual([]);
  });
});

describe("choosePlan", () => {
  it("picks the cheapest partition and reports its saving against one per box", () => {
    const pkgs = packages(3);
    // "1+2 · 3" is cheapest: 1+2 is cheap, every other group dear.
    const price = (n: number[]) => (n.length === 1 ? 1000 : n.join("+") === "1+2" ? 1500 : 5000);
    const choice = choosePlan(pkgs, allSets(pkgs, price), none);
    expect(keys(choice.cheapest)).toBe("1+2 · 3");
    expect(choice.cheapest?.totalCents).toBe(2500);
    expect(choice.cheapest?.shipments.map((s) => s.rate.amountCents)).toEqual([1500, 1000]);
    expect(keys(choice.oneLabelPerBox)).toBe("1 · 2 · 3");
    expect(choice.oneLabelPerBox?.totalCents).toBe(3000);
    expect(choice.savingCents).toBe(500);
  });

  it("takes each set's cheapest rate by compareRates", () => {
    const pkgs = packages(1);
    const sets = allSets(pkgs, () => [
      rate(900, { serviceName: "Slow", deliveryDays: 5 }),
      rate(900, { serviceName: "Fast", deliveryDays: 1 }),
      rate(1200),
    ]);
    expect(choosePlan(pkgs, sets, none).cheapest?.shipments[0]?.rate.serviceName).toBe("Fast");
  });

  it("leaves out sets without a purchasable rate and quote-only providers", () => {
    const pkgs = packages(3);
    const price = (n: number[]): Rate[] | null => {
      if (n.length === 1) return [rate(1000)];
      // The whole order quotes cheapest only at a quote-only provider.
      if (n.length === 3) return [rate(100, { provider: "BRIDGE_SOURCE" })];
      if (n.join("+") === "2+3") return null; // refused
      return [rate(1800)];
    };
    const sets = allSets(pkgs, price);
    const choice = choosePlan(pkgs, sets, bridgeQuoteOnly);
    expect(keys(choice.cheapest)).toBe("1+2 · 3");
    const listed = listPlans(pkgs, sets, bridgeQuoteOnly).map(keys);
    expect(listed).not.toContain("1+2+3");
    expect(listed).not.toContain("1 · 2+3");
    expect(listed).toContain("1 · 2 · 3");
    expect(listed).toHaveLength(3);
  });

  it("always offers one per box when every single has a rate", () => {
    const pkgs = packages(4);
    const sets = allSets(pkgs, (n) => (n.length === 1 ? 1000 : null));
    const choice = choosePlan(pkgs, sets, none);
    expect(keys(choice.cheapest)).toBe("1 · 2 · 3 · 4");
    expect(choice.savingCents).toBe(0);
    expect(listPlans(pkgs, sets, none).map(keys)).toEqual(["1 · 2 · 3 · 4"]);
  });

  it("has no one per box, nor a saving, when a single has no rate", () => {
    const pkgs = packages(2);
    const sets = allSets(pkgs, (n) => (n.join("+") === "2" ? null : 1000));
    const choice = choosePlan(pkgs, sets, none);
    expect(keys(choice.cheapest)).toBe("1+2");
    expect(choice.oneLabelPerBox).toBeUndefined();
    expect(choice.savingCents).toBeNull();
  });

  it("has no plan when the packages can't be covered", () => {
    const pkgs = packages(2);
    const choice = choosePlan(
      pkgs,
      allSets(pkgs, () => null),
      none,
    );
    expect(choice).toEqual({ cheapest: undefined, oneLabelPerBox: undefined, savingCents: null });
  });

  it("ignores sets with a package outside the unlabelled ones", () => {
    const pkgs = packages(3);
    const sets = allSets(pkgs, (n) => (n.includes(3) && n.length > 1 ? 1 : 1000));
    // Box 3 already has a live label: plans are formed from 1 and 2 only.
    const choice = choosePlan(pkgs.slice(0, 2), sets, none);
    expect(keys(choice.cheapest)).toBe("1+2");
  });

  it("breaks a price tie with fewer shipments", () => {
    const pkgs = packages(2);
    // 1+2 costs exactly what the two singles do.
    const sets = allSets(pkgs, (n) => (n.length === 1 ? 1000 : 2000));
    expect(keys(choosePlan(pkgs, sets, none).cheapest)).toBe("1+2");
  });

  it("breaks a tie in price and shipments by compareRates on the sets in key order", () => {
    const pkgs = packages(3);
    // "1+2 · 3" and "1 · 2+3" cost the same; by key, "1 · 2+3" starts with the cheaper set.
    const price = (n: number[]): Rate[] | null => {
      const key = n.join("+");
      if (key === "1") return [rate(1000, { deliveryDays: 1 })];
      if (key === "3") return [rate(1000, { deliveryDays: 2 })];
      if (key === "1+2" || key === "2+3") return [rate(1500, { deliveryDays: 2 })];
      return null;
    };
    expect(keys(choosePlan(pkgs, allSets(pkgs, price), none).cheapest)).toBe("1 · 2+3");
  });

  it("breaks a full tie by key, and gives the same plan whatever the input order", () => {
    const pkgs = packages(4);
    const sets = allSets(pkgs, flat);
    const expected = "1+2+3+4";
    expect(keys(choosePlan(pkgs, sets, none).cheapest)).toBe(expected);

    // Pairs all tie: "1+2 · 3+4" is first by key among the two-shipment plans.
    const pairs = allSets(pkgs, (n) => (n.length === 2 ? 1000 : null));
    const first = keys(choosePlan(pkgs, pairs, none).cheapest);
    expect(first).toBe("1+2 · 3+4");
    const shuffled = choosePlan([...pkgs].reverse(), [...pairs].reverse(), none);
    expect(keys(shuffled.cheapest)).toBe(first);
    expect(listPlans([...pkgs].reverse(), [...pairs].reverse(), none).map(keys)).toEqual(
      listPlans(pkgs, pairs, none).map(keys),
    );
  });

  it("chooses among identical boxes without enumerating their duplicate plans", () => {
    // 12 identical boxes: a set-partition search would face 4,213,597 plans.
    const pkgs = packages(12, () => "same");
    const sets = allSets(pkgs, surcharge);
    const choice = choosePlan(pkgs, sets, none);
    expect(choice.cheapest?.shipments).toHaveLength(1);
    expect(choice.savingCents).toBe(500 * 11);
    expect(listPlans(pkgs, sets, none)).toHaveLength(51); // 77 integer partitions, capped
  });
});
