import type { PickGroupFilter } from "@woolrus/contracts";
import { describe, expect, it } from "vitest";
import {
  type AssignGroup,
  assignPickGroups,
  type GroupLine,
  type GroupOrder,
  pickGroupsOf,
} from "./group-assign";

// SPEC-picking A2, success criterion 24: assignment is pure, so these need no database.

const FRAGRANCE = "0f4c1a52-6c1e-4b2f-9a59-3b0e5a2f7c11";
const OTHER_TYPE = "7d2b9e40-1f3a-4c8d-8e61-2a5b6c7d8e90";

let n = 0;
/** One line, 1 unit at 1 lb unless overridden. */
function line(extra: Partial<GroupLine> = {}): GroupLine {
  return {
    key: `k-${Math.random()}`,
    name: "Plain",
    quantity: 1,
    variationWeightOz: null,
    productWeightOz: 16,
    sku: null,
    lumexiaItemTypeId: null,
    ...extra,
  };
}

/** An order in queue order (the caller sorts). */
function order(lines: GroupLine[] = [line()]): GroupOrder {
  n += 1;
  return {
    id: `order-${n}`,
    number: `${1000 + n}`,
    version: 1,
    orderedAt: new Date(2026, 10, 1, 0, n),
    lines,
  };
}

let g = 0;
function group(...filters: PickGroupFilter[]): AssignGroup {
  g += 1;
  return { id: `group-${g}`, name: `Group ${g}`, filters, match: "any" };
}

/** A group set to "Only these items" (SPEC-picking A3). */
const only = (...filters: PickGroupFilter[]): AssignGroup => ({
  ...group(...filters),
  match: "all",
});

const name = (value: string): PickGroupFilter => ({ type: "nameContains", value });
const sku = (value: string): PickGroupFilter => ({ type: "skuContains", value });
const itemType = (id: string): PickGroupFilter => ({ type: "itemType", lumexiaItemTypeId: id });

const limits = { allowMultiple: false, maxOrders: 10, maxWeightOz: null };
const ids = (card: { orders: { id: string }[] } | undefined) => card?.orders.map((o) => o.id);

describe("assignPickGroups", () => {
  it("matches name contains ignoring case", () => {
    const sample = order([line({ name: "Yarn SAMPLE card" })]);
    const plain = order();

    const [samples, rest] = assignPickGroups([sample, plain], [group(name("sample"))], limits);

    expect(ids(samples)).toEqual([sample.id]);
    expect(ids(rest)).toEqual([plain.id]);
    expect(rest?.group).toBeNull();
  });

  it("matches SKU contains ignoring case and surrounding spaces", () => {
    const hit = order([line({ sku: "  wool-smp-1 " })]);
    const miss = order([line({ sku: "WOOL-1" })]);
    const none = order([line({ sku: null })]);

    const [card] = assignPickGroups([hit, miss, none], [group(sku("-SMP"))], limits);

    expect(ids(card)).toEqual([hit.id]);
  });

  it("matches the product's Lumexia item type, never an unlinked product", () => {
    const oil = order([line({ lumexiaItemTypeId: FRAGRANCE.toUpperCase() })]);
    const other = order([line({ lumexiaItemTypeId: OTHER_TYPE })]);
    const unlinked = order([line({ lumexiaItemTypeId: null, name: FRAGRANCE })]);

    const [card] = assignPickGroups([oil, other, unlinked], [group(itemType(FRAGRANCE))], limits);

    expect(ids(card)).toEqual([oil.id]);
  });

  it("matches an order when any line matches any filter", () => {
    const byName = order([line(), line({ name: "Pail of base" })]);
    const bySku = order([line({ sku: "X-SMP" }), line()]);
    const neither = order([line(), line()]);

    const [card, rest] = assignPickGroups(
      [byName, bySku, neither],
      [group(name("pail"), sku("smp"))],
      limits,
    );

    expect(ids(card)).toEqual([byName.id, bySku.id]);
    expect(ids(rest)).toEqual([neither.id]);
  });

  it("never matches on a line with nothing left to pick", () => {
    const voided = order([line({ name: "Sample", quantity: 0 }), line()]);

    const [card, rest] = assignPickGroups([voided], [group(name("sample"))], limits);

    expect(ids(card)).toEqual([]);
    expect(ids(rest)).toEqual([voided.id]);
  });

  it("puts an order only in the first matching group, by position, with several groups off", () => {
    const both = order([line({ name: "Sample pail" })]);
    const first = group(name("sample"));
    const middle = group(name("candle"));
    const third = group(name("pail"));

    const cards = assignPickGroups([both], [first, middle, third], limits);
    expect(cards.map(ids)).toEqual([[both.id], [], [], []]);

    // The admin moves the third group to the top: it wins now.
    const moved = assignPickGroups([both], [third, first, middle], limits);
    expect(moved.map((c) => c.group?.id ?? null)).toEqual([third.id, first.id, middle.id, null]);
    expect(moved.map(ids)).toEqual([[both.id], [], [], []]);
  });

  it("puts an order in every matching group with several groups on", () => {
    const both = order([line({ name: "Sample pail" })]);
    const cards = assignPickGroups(
      [both],
      [group(name("sample")), group(name("candle")), group(name("pail"))],
      { ...limits, allowMultiple: true },
    );

    expect(cards.map(ids)).toEqual([[both.id], [], [both.id], []]);
  });

  it("gives the catch-all exactly the unmatched orders in both modes", () => {
    const orders = [
      order([line({ name: "Sample" })]),
      order(),
      order([line({ name: "Pail" }), line({ name: "Sample" })]),
      order(),
    ];
    const groups = [group(name("sample")), group(name("pail"))];
    for (const allowMultiple of [false, true]) {
      const cards = assignPickGroups(orders, groups, { ...limits, allowMultiple });
      const rest = cards.at(-1);
      expect(rest?.group).toBeNull();
      expect(ids(rest)).toEqual([orders[1]?.id, orders[3]?.id]);
      const shown = new Set(cards.flatMap((c) => ids(c) ?? []));
      expect(shown.size).toBe(orders.length);
    }
  });

  it("returns every group, empty ones included, then the catch-all, even with no orders", () => {
    const cards = assignPickGroups([], [group(name("a")), group(name("b"))], limits);

    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(card).toMatchObject({
        orders: [],
        units: 0,
        weightOz: 0,
        oldest: null,
        batch: { orders: [], weightOz: 0, overWeight: false },
      });
    }
  });

  it("totals units, weight, missing weights and the oldest order", () => {
    const a = order([line({ quantity: 2 }), line({ productWeightOz: null })]);
    const b = order([line({ variationWeightOz: 8, quantity: 3 })]);
    a.orderedAt = new Date(2026, 9, 1);

    const [rest] = assignPickGroups([b, a], [], limits);

    expect(rest).toMatchObject({
      units: 6,
      weightOz: 32 + 24,
      missingWeightCount: 1,
      oldest: { number: a.number },
    });
  });

  describe("batch", () => {
    it("takes orders in queue order up to the batch size", () => {
      const orders = [order(), order(), order(), order()];

      const [rest] = assignPickGroups(orders, [], { ...limits, maxOrders: 3 });

      expect(ids(rest?.batch)).toEqual(orders.slice(0, 3).map((o) => o.id));
      expect(rest?.batch).toMatchObject({ weightOz: 48, overWeight: false });
    });

    it("skips an order that would go over the weight limit and keeps filling", () => {
      const first = order([line({ productWeightOz: 400 })]);
      const heavy = order([line({ productWeightOz: 500 })]);
      const light = order([line({ productWeightOz: 300 })]);

      const [rest] = assignPickGroups([first, heavy, light], [], { ...limits, maxWeightOz: 800 });

      expect(ids(rest?.batch)).toEqual([first.id, light.id]);
      expect(rest?.batch.weightOz).toBe(700);
    });

    it("takes a first order over the limit by itself alone, flagged overWeight", () => {
      const huge = order([line({ productWeightOz: 1000 })]);
      const small = order();

      const [rest] = assignPickGroups([huge, small], [], { ...limits, maxWeightOz: 800 });

      expect(rest?.batch).toEqual({
        orders: [{ id: huge.id, number: huge.number, version: 1 }],
        weightOz: 1000,
        overWeight: true,
      });
    });

    it("skips a later order over the limit by itself", () => {
      const small = order();
      const huge = order([line({ productWeightOz: 1000 })]);

      const [rest] = assignPickGroups([small, huge], [], { ...limits, maxWeightOz: 800 });

      expect(ids(rest?.batch)).toEqual([small.id]);
      expect(rest?.batch.overWeight).toBe(false);
    });
  });

  // SPEC-picking A3, success criterion 29: "Only these items".
  describe("match all", () => {
    it("takes an order whose lines all match some filter, not one with an unmatched line", () => {
      const pails = order([line({ name: "Wax pail 5 gal" }), line({ name: "Dye pail" })]);
      const mixed = order([line({ name: "Wax pail 5 gal" }), line({ name: "Fragrance oil" })]);

      const [card, rest] = assignPickGroups([pails, mixed], [only(name("pail"))], limits);

      expect(ids(card)).toEqual([pails.id]);
      expect(ids(rest)).toEqual([mixed.id]);
    });

    it("lets each line match a different filter", () => {
      const pailAndLid = order([line({ name: "Wax pail" }), line({ name: "Pail lid" })]);
      const lidAndOil = order([line({ name: "Lid" }), line({ name: "Fragrance oil" })]);

      const [card] = assignPickGroups(
        [pailAndLid, lidAndOil],
        [only(name("pail"), sku("LID"), name("lid"))],
        limits,
      );

      expect(ids(card)).toEqual([pailAndLid.id]);
    });

    it("ignores a line with nothing left to pick", () => {
      const pailAndVoided = order([line({ name: "Pail" }), line({ name: "Oil", quantity: 0 })]);

      const [card] = assignPickGroups([pailAndVoided], [only(name("pail"))], limits);

      expect(ids(card)).toEqual([pailAndVoided.id]);
    });

    it("never takes an order with no line left to pick", () => {
      const empty = order([line({ name: "Pail", quantity: 0 })]);

      const [card, rest] = assignPickGroups([empty], [only(name("pail"))], limits);

      expect(ids(card)).toEqual([]);
      expect(ids(rest)).toEqual([empty.id]);
    });

    it("sends a turned-away order to the next matching group, else the catch-all", () => {
      const pails = order([line({ name: "Pail" })]);
      const mixed = order([line({ name: "Pail" }), line({ name: "Oil" })]);
      const oil = order([line({ name: "Oil" })]);
      const groups = [only(name("pail")), group(name("pail"))];

      const [onlyPails, anyPail, rest] = assignPickGroups([pails, mixed, oil], groups, limits);

      expect(ids(onlyPails)).toEqual([pails.id]);
      expect(ids(anyPail)).toEqual([mixed.id]);
      expect(ids(rest)).toEqual([oil.id]);
    });

    it("with several groups on, sends an order no group takes to the catch-all", () => {
      const mixed = order([line({ name: "Pail" }), line({ name: "Oil" })]);

      const [onlyPails, rest] = assignPickGroups([mixed], [only(name("pail"))], {
        ...limits,
        allowMultiple: true,
      });

      expect(ids(onlyPails)).toEqual([]);
      expect(ids(rest)).toEqual([mixed.id]);
    });

    it("turns away an order with an unlinked product under an item type filter", () => {
      const oils = order([
        line({ lumexiaItemTypeId: FRAGRANCE }),
        line({ lumexiaItemTypeId: FRAGRANCE }),
      ]);
      const withUnlinked = order([line({ lumexiaItemTypeId: FRAGRANCE }), line()]);

      const [card, rest] = assignPickGroups(
        [oils, withUnlinked],
        [only(itemType(FRAGRANCE))],
        limits,
      );

      expect(ids(card)).toEqual([oils.id]);
      expect(ids(rest)).toEqual([withUnlinked.id]);
    });

    it("with several groups on, never puts an order in an all group that turns it away", () => {
      const pails = order([line({ name: "Pail" })]);
      const mixed = order([line({ name: "Pail" }), line({ name: "Oil" })]);
      const groups = [only(name("pail")), group(name("pail"))];

      const [onlyPails, anyPail, rest] = assignPickGroups([pails, mixed], groups, {
        ...limits,
        allowMultiple: true,
      });

      expect(ids(onlyPails)).toEqual([pails.id]);
      expect(ids(anyPail)).toEqual([pails.id, mixed.id]);
      expect(ids(rest)).toEqual([]);
    });
  });

  it("is deterministic", () => {
    const orders = [order([line({ name: "Sample" })]), order(), order([line({ sku: "P-1" })])];
    const groups = [group(name("sample")), group(sku("p-"))];

    expect(assignPickGroups(orders, groups, limits)).toEqual(
      assignPickGroups(orders, groups, limits),
    );
  });
});

describe("pickGroupsOf", () => {
  it("names the first matching group, or every match when orders may sit in several", () => {
    const soap = group(name("soap"));
    const bars = group(name("bar"));
    const loner = group(name("candle"));
    const both = order([line({ name: "Soap Bar" })]);
    const groups = [soap, bars, loner];
    expect(pickGroupsOf(both, groups, false)).toEqual([soap.id]);
    expect(pickGroupsOf(both, groups, true)).toEqual([soap.id, bars.id]);
    expect(pickGroupsOf(order([line({ name: "Lotion" })]), groups, true)).toEqual([]);
  });

  it("agrees with the cards assignPickGroups builds", () => {
    const groups = [group(name("soap")), only(sku("BAR")), group(name("bar"))];
    const orders = [
      order([line({ name: "Soap Bar", sku: "BAR-1" })]),
      order([line({ name: "Lotion", sku: "BAR-2" })]),
      order([line({ name: "Candle" })]),
    ];
    for (const allowMultiple of [false, true]) {
      const cards = assignPickGroups(orders, groups, { ...limits, allowMultiple });
      for (const o of orders) {
        const fromCards = groups
          .filter((_, index) => ids(cards[index])?.includes(o.id))
          .map((gr) => gr.id);
        expect(pickGroupsOf(o, groups, allowMultiple)).toEqual(fromCards);
      }
    }
  });
});
