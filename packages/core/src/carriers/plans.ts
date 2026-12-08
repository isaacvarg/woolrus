// The cheapest-grouping rule (SPEC-shipment-plans "Choosing the plan"). Pure: given an order's
// unlabelled packages and the rate sets quoted for them, it finds the plans (partitions of the
// packages into quoted sets) and the cheapest one. Each set ships on its own cheapest purchasable
// rate, by `compareRates`, so the pre-selection, the quote log and QA's reason check agree.
//
// Packages of the same `shape` (same parcel: dimensions and weight) are interchangeable: their
// sets are quoted once and copied, so plans that differ only by which identical box goes where
// are one plan. The search runs on the multiset of shapes: a state is how many boxes of each
// shape are left, so k shapes with counts c₁…cₖ have ∏(cᵢ+1) states (2ⁿ when all differ).

import type { ProviderId } from "../adapters/shipping/provider";
import { type ComparableRate, cheapestPurchasable, compareRates } from "./compare";

/** An unlabelled package. `shape` defaults to the id: no two packages alike. */
export type PlanPackage = { id: string; number: number; shape?: string };

/** A quoted set of packages with its rates. Sets including any other package take no part. */
export type PlanRateSet<R extends ComparableRate> = {
  id: string;
  key: string;
  packageIds: readonly string[];
  rates: readonly R[];
};

export type PlanShipment<R extends ComparableRate> = { set: PlanRateSet<R>; rate: R };

/** Shipments in key order (by package numbers). */
export type Plan<R extends ComparableRate> = { shipments: PlanShipment<R>[]; totalCents: number };

export type PlanChoice<R extends ComparableRate> = {
  /** The plan to pre-select; undefined when the sets can't cover every package. */
  cheapest: Plan<R> | undefined;
  /** Every package on its own: undefined when a single has no purchasable rate. */
  oneLabelPerBox: Plan<R> | undefined;
  /** `oneLabelPerBox` minus `cheapest`, when there are both. */
  savingCents: number | null;
};

/** Up to this many packages, `listPlans` lists every plan (Bell(8) = 4,140). */
export const LIST_ALL_PLANS_UP_TO = 8;
/** Above it, the cheapest this many, plus one per box. */
export const LISTED_PLANS_CAP = 50;

export function choosePlan<R extends ComparableRate>(
  packages: readonly PlanPackage[],
  sets: readonly PlanRateSet<R>[],
  quoteOnly: ReadonlySet<ProviderId>,
): PlanChoice<R> {
  const search = new PlanSearch(packages, sets, quoteOnly);
  const cheapest = search.top(1)[0];
  const oneLabelPerBox = search.oneLabelPerBox();
  return {
    cheapest,
    oneLabelPerBox,
    savingCents:
      cheapest && oneLabelPerBox ? oneLabelPerBox.totalCents - cheapest.totalCents : null,
  };
}

/**
 * The plans for QA's Change dialog, cheapest first (ties as `choosePlan` breaks them): every plan
 * up to 8 packages, otherwise the 50 cheapest plus one per box.
 */
export function listPlans<R extends ComparableRate>(
  packages: readonly PlanPackage[],
  sets: readonly PlanRateSet<R>[],
  quoteOnly: ReadonlySet<ProviderId>,
): Plan<R>[] {
  const search = new PlanSearch(packages, sets, quoteOnly);
  if (packages.length <= LIST_ALL_PLANS_UP_TO) return search.top(Number.POSITIVE_INFINITY);
  const plans = search.top(LISTED_PLANS_CAP);
  const perBox = search.oneLabelPerBox();
  if (perBox && !plans.some((plan) => samePlan(plan, perBox))) plans.push(perBox);
  return plans;
}

/** Cheaper, then fewer shipments, then sets in key order by `compareRates`, then by key. */
export function comparePlans<R extends ComparableRate>(a: Plan<R>, b: Plan<R>): number {
  const byCost = a.totalCents - b.totalCents || a.shipments.length - b.shipments.length;
  if (byCost) return byCost;
  for (let i = 0; i < a.shipments.length; i++) {
    const order = compareRates(at(a.shipments, i).rate, at(b.shipments, i).rate);
    if (order) return order;
  }
  for (let i = 0; i < a.shipments.length; i++) {
    const order = compareKeys(at(a.shipments, i).set.key, at(b.shipments, i).set.key);
    if (order) return order;
  }
  return 0;
}

/** Keys are package numbers joined by `+`: compared number by number, so "1+2" < "1+10" < "2". */
function compareKeys(a: string, b: string): number {
  const x = a.split("+").map(Number);
  const y = b.split("+").map(Number);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const order = at(x, i) - at(y, i);
    if (order) return order;
  }
  return x.length - y.length;
}

function samePlan<R extends ComparableRate>(a: Plan<R>, b: Plan<R>): boolean {
  return (
    a.shipments.length === b.shipments.length &&
    a.shipments.every((s, i) => s.set.id === at(b.shipments, i).set.id)
  );
}

function at<T>(items: readonly T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`index ${i} out of range`);
  return item;
}

/** Each package's own (one-box) set's best purchasable rate: its price and service. */
function singleQuotes<R extends ComparableRate>(
  sets: readonly PlanRateSet<R>[],
  quoteOnly: ReadonlySet<ProviderId>,
): Map<string, string> {
  const quotes = new Map<string, string>();
  for (const set of sets) {
    const [id, ...more] = set.packageIds;
    if (id === undefined || more.length > 0) continue;
    const best = cheapestPurchasable(set.rates, quoteOnly);
    if (!best) continue;
    quotes.set(
      id,
      [
        best.amountCents,
        best.deliveryDays ?? "",
        best.provider,
        best.serviceCode,
        best.serviceName,
      ].join("|"),
    );
  }
  return quotes;
}

/** A set's kind: how many boxes of each shape it holds, as a mixed-radix index. */
type SetType = { index: number; digits: number[]; amountCents: number };
type Cost = { total: number; count: number };

class PlanSearch<R extends ComparableRate> {
  /** Package ids per shape, by package number. Shapes in order of their first package. */
  private readonly shapes: string[][] = [];
  private readonly radix: number[] = [];
  private readonly states: number;
  private readonly full: number;
  private readonly numbers = new Map<string, number>();
  /** Purchasable sets by their sorted package ids, with their best rate. */
  private readonly byMembers = new Map<string, PlanShipment<R>>();
  private readonly types = new Map<number, SetType>();
  /** Available types, largest index first: plans are generated as non-increasing sequences. */
  private readonly typeOrder: SetType[];
  /** The least (total, shipments) covering each state: the search's lower bound. */
  private readonly least: Cost[];

  constructor(
    packages: readonly PlanPackage[],
    sets: readonly PlanRateSet<R>[],
    quoteOnly: ReadonlySet<ProviderId>,
  ) {
    const sorted = [...packages].sort((a, b) => a.number - b.number);
    const single = singleQuotes(sets, quoteOnly);
    const shapeOf = new Map<string, number>();
    const shapeIndex = new Map<string, number>();
    for (const pkg of sorted) {
      this.numbers.set(pkg.id, pkg.number);
      // Group answers are copied between alike sets, but each box's own quote is fetched on its
      // own: alike boxes are only interchangeable while those match too (a timeout, a price move).
      const shape =
        pkg.shape === undefined ? `id:${pkg.id}` : `${pkg.shape}\n${single.get(pkg.id) ?? "-"}`;
      let s = shapeIndex.get(shape);
      if (s === undefined) {
        s = this.shapes.length;
        shapeIndex.set(shape, s);
        this.shapes.push([]);
      }
      shapeOf.set(pkg.id, s);
      this.shapes[s]?.push(pkg.id);
    }
    let states = 1;
    for (const ids of this.shapes) {
      this.radix.push(states);
      states *= ids.length + 1;
    }
    this.states = states;
    this.full = states - 1;

    for (const set of sets) {
      const ids = [...set.packageIds];
      if (ids.length === 0 || new Set(ids).size !== ids.length) continue;
      if (!ids.every((id) => shapeOf.has(id))) continue;
      const best = cheapestPurchasable(set.rates, quoteOnly);
      if (!best) continue;
      const shipment = { set, rate: best };
      const members = this.membersKey(ids);
      const known = this.byMembers.get(members);
      // Two sets for the same boxes shouldn't happen (keys are unique); if they do, pick one the
      // same way whatever the input order.
      if (!known || (compareRates(best, known.rate) || (set.id < known.set.id ? -1 : 1)) < 0) {
        this.byMembers.set(members, shipment);
      }
    }
    for (const [members, shipment] of this.byMembers) {
      const digits = this.shapes.map(() => 0);
      for (const id of members.split("\n")) {
        const s = shapeOf.get(id) ?? 0;
        digits[s] = at(digits, s) + 1;
      }
      const index = this.encode(digits);
      const known = this.types.get(index);
      // Alike sets are quoted alike; if not, the type is priced by its cheapest.
      if (!known || shipment.rate.amountCents < known.amountCents) {
        this.types.set(index, { index, digits, amountCents: shipment.rate.amountCents });
      }
    }
    this.typeOrder = [...this.types.values()].sort((a, b) => b.index - a.index);
    this.least = this.leastCosts();
  }

  /** The `limit` best plans by `comparePlans`. */
  top(limit: number): Plan<R>[] {
    if (this.full === 0 || !Number.isFinite(this.cost(this.full).total)) return [];
    let found: Plan<R>[] = [];
    let threshold: Cost | undefined;
    const keep = () => {
      found.sort(comparePlans);
      found = found.slice(0, limit);
      const last = found[limit - 1];
      threshold = last && { total: last.totalCents, count: last.shipments.length };
    };
    const visit = (left: number, max: number, chosen: SetType[], spent: Cost) => {
      if (left === 0) {
        const plan = this.materialise(chosen);
        if (plan) found.push(plan);
        if (found.length >= Math.max(2 * limit, 64) || (limit === 1 && found.length > 1)) keep();
        return;
      }
      const leftDigits = this.decode(left);
      for (const type of this.typeOrder) {
        if (type.index > max || type.index > left) continue;
        if (!type.digits.every((d, i) => d <= at(leftDigits, i))) continue;
        const rest = left - type.index;
        const after = this.cost(rest);
        if (!Number.isFinite(after.total)) continue;
        const bound = {
          total: spent.total + type.amountCents + after.total,
          count: spent.count + 1 + after.count,
        };
        if (threshold && (bound.total - threshold.total || bound.count - threshold.count) > 0) {
          continue;
        }
        chosen.push(type);
        visit(rest, type.index, chosen, {
          total: spent.total + type.amountCents,
          count: spent.count + 1,
        });
        chosen.pop();
      }
    };
    visit(this.full, this.full, [], { total: 0, count: 0 });
    keep();
    return found;
  }

  oneLabelPerBox(): Plan<R> | undefined {
    const shipments: PlanShipment<R>[] = [];
    for (const id of [...this.numbers.keys()]) {
      const shipment = this.byMembers.get(id);
      if (!shipment) return undefined;
      shipments.push(shipment);
    }
    return shipments.length ? this.plan(shipments) : undefined;
  }

  /** Concrete sets for a sequence of types: each takes the lowest-numbered boxes of its shapes. */
  private materialise(types: readonly SetType[]): Plan<R> | undefined {
    const next = this.shapes.map(() => 0);
    const shipments: PlanShipment<R>[] = [];
    for (const type of types) {
      const ids: string[] = [];
      type.digits.forEach((count, s) => {
        const pool = at(this.shapes, s);
        for (let k = 0; k < count; k++) ids.push(at(pool, at(next, s) + k));
        next[s] = at(next, s) + count;
      });
      const shipment = this.byMembers.get(this.membersKey(ids));
      // Alike boxes' sets weren't all quoted: this assignment isn't a plan.
      if (!shipment) return undefined;
      shipments.push(shipment);
    }
    return this.plan(shipments);
  }

  private plan(shipments: PlanShipment<R>[]): Plan<R> {
    shipments.sort((a, b) => compareKeys(a.set.key, b.set.key));
    return { shipments, totalCents: shipments.reduce((sum, s) => sum + s.rate.amountCents, 0) };
  }

  /**
   * Least (total, shipments) per state, by dynamic programming over sub-multisets: O(3ⁿ) when
   * every box differs. Each step takes a set holding the state's first remaining shape.
   */
  private leastCosts(): Cost[] {
    const least: Cost[] = Array.from({ length: this.states }, () => ({
      total: Number.POSITIVE_INFINITY,
      count: Number.POSITIVE_INFINITY,
    }));
    least[0] = { total: 0, count: 0 };
    for (let state = 1; state < this.states; state++) {
      const digits = this.decode(state);
      const first = digits.findIndex((d) => d > 0);
      const sub = digits.map(() => 0);
      sub[first] = 1;
      for (;;) {
        const type = this.types.get(this.encode(sub));
        if (type) {
          const rest = at(least, state - type.index);
          const total = rest.total + type.amountCents;
          const count = rest.count + 1;
          const best = at(least, state);
          if (total < best.total || (total === best.total && count < best.count)) {
            least[state] = { total, count };
          }
        }
        // Next sub-multiset (odometer), keeping at least one of the first shape.
        let i = first;
        while (i < sub.length) {
          const floor = i === first ? 1 : 0;
          if (at(sub, i) < at(digits, i)) {
            sub[i] = at(sub, i) + 1;
            break;
          }
          sub[i] = floor;
          i++;
        }
        if (i === sub.length) break;
      }
    }
    return least;
  }

  private cost(state: number): Cost {
    return at(this.least, state);
  }

  private encode(digits: readonly number[]): number {
    return digits.reduce((sum, d, i) => sum + d * at(this.radix, i), 0);
  }

  private decode(state: number): number[] {
    return this.shapes.map((ids) => {
      const d = state % (ids.length + 1);
      state = Math.floor(state / (ids.length + 1));
      return d;
    });
  }

  private membersKey(ids: readonly string[]): string {
    return [...ids].sort().join("\n");
  }
}
