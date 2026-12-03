import type { PickGroupCard, PickGroupFilter, PickGroupMatch } from "@woolrus/contracts";
import { containsIgnoringCase } from "../workflow/conditions";
import { type SuggestionLine, type SuggestionOrder, weighOrder } from "./suggest";

// Pick group assignment (SPEC-picking A2 "Pick groups"). Pure and deterministic: the same queue
// and groups give the same cards. A group only chooses orders; **Pick these** takes them in queue
// order, with no overlap ordering inside a group (A2 decision 5).

/** A candidate line with what the filters read: the SKU to search and the product's item type. */
export type GroupLine = SuggestionLine & {
  /** The variation's SKU, else the product's, else the line's own. */
  sku: string | null;
  /** `Product.lumexiaItemTypeId`; null when the product isn't linked to Lumexia. */
  lumexiaItemTypeId: string | null;
};

export type GroupOrder = Omit<SuggestionOrder, "lines"> & { lines: GroupLine[] };

export type AssignGroup = {
  id: string;
  name: string;
  filters: readonly PickGroupFilter[];
  match: PickGroupMatch;
};

export type GroupLimits = {
  allowMultiple: boolean;
  /** `Settings.pickBatchMaxOrders`: one cart's slots. */
  maxOrders: number;
  /** `Settings.pickBatchMaxWeightOz`: the cart weight limit; null is off. */
  maxWeightOz: number | null;
};

/** Whether one line matches one filter (the table in SPEC-picking A2 "Pick groups"). */
export function lineMatches(line: GroupLine, filter: PickGroupFilter): boolean {
  switch (filter.type) {
    case "nameContains":
      return containsIgnoringCase(line.name, filter.value);
    case "skuContains":
      // Spaces around the SKU can't matter: the filter text is trimmed (the contract parses stored
      // filters too), so it never starts or ends with one.
      return line.sku !== null && containsIgnoringCase(line.sku, filter.value);
    case "itemType":
      return (
        line.lumexiaItemTypeId !== null &&
        line.lumexiaItemTypeId.toLowerCase() === filter.lumexiaItemTypeId.toLowerCase()
      );
  }
}

/**
 * `any`: one of the order's lines matches one of the group's filters (A2 decision 2). `all`: every
 * line matches one of them (A3). The candidate read already keeps only physical lines; a line with
 * nothing left to pick is skipped here as well, so it never blocks `all`.
 */
function orderMatches(order: GroupOrder, group: AssignGroup): boolean {
  const lines = order.lines.filter((line) => line.quantity > 0);
  const hit = (line: GroupLine) => group.filters.some((filter) => lineMatches(line, filter));
  return group.match === "all" ? lines.length > 0 && lines.every(hit) : lines.some(hit);
}

/**
 * The ids of the groups (in `position` order) an order falls into: the first that matches, or every
 * one that does when `allowMultiple`. Empty means the catch-all. Insert rules' pick group condition
 * reads this, so it agrees with the Pending queue.
 */
export function pickGroupsOf(
  order: GroupOrder,
  groups: readonly AssignGroup[],
  allowMultiple: boolean,
): string[] {
  const ids: string[] = [];
  for (const group of groups) {
    if (!orderMatches(order, group)) continue;
    ids.push(group.id);
    if (!allowMultiple) break;
  }
  return ids;
}

/**
 * Sorts `orders` (already in queue order: priority desc, oldest, id, and holding only lines a
 * batch walks for) into `groups` (in `position` order), then the catch-all, which holds the orders
 * no group matched. One entry per group, empty ones included, so the screen's layout stays put.
 */
export function assignPickGroups(
  orders: readonly GroupOrder[],
  groups: readonly AssignGroup[],
  { allowMultiple, maxOrders, maxWeightOz }: GroupLimits,
): PickGroupCard[] {
  const members = new Map<string, GroupOrder[]>(groups.map((group) => [group.id, []]));
  const rest: GroupOrder[] = [];
  for (const order of orders) {
    const ids = pickGroupsOf(order, groups, allowMultiple);
    for (const id of ids) members.get(id)?.push(order);
    if (ids.length === 0) rest.push(order);
  }

  const limits = { maxOrders, maxWeightOz };
  return [
    ...groups.map((group) =>
      toCard({ id: group.id, name: group.name }, members.get(group.id) ?? [], limits),
    ),
    toCard(null, rest, limits),
  ];
}

const ref = ({ id, number, version }: GroupOrder) => ({ id, number, version });

function toCard(
  group: PickGroupCard["group"],
  orders: GroupOrder[],
  limits: Omit<GroupLimits, "allowMultiple">,
): PickGroupCard {
  let units = 0;
  let hundredths = 0;
  let missingWeightCount = 0;
  for (const order of orders) {
    const weight = weighOrder(order);
    hundredths += weight.hundredths;
    missingWeightCount += weight.missing;
    for (const line of order.lines) units += line.quantity;
  }
  const oldest = orders.length
    ? orders.reduce((a, b) => (b.orderedAt < a.orderedAt ? b : a))
    : null;
  return {
    group,
    orders: orders.map(ref),
    units,
    weightOz: hundredths / 100,
    missingWeightCount,
    oldest: oldest && { number: oldest.number, orderedAt: oldest.orderedAt },
    batch: cartOf(orders, limits),
  };
}

/**
 * One cart from the group, in queue order: skip an order that would go over the weight limit,
 * stop at `maxOrders`. A first order over the limit by itself goes alone, flagged `overWeight`.
 */
function cartOf(
  orders: GroupOrder[],
  { maxOrders, maxWeightOz }: Omit<GroupLimits, "allowMultiple">,
): PickGroupCard["batch"] {
  const limit = maxWeightOz === null ? null : maxWeightOz * 100;
  const fits = (hundredths: number) => limit === null || hundredths <= limit;
  const [first] = orders;
  if (first && !fits(weighOrder(first).hundredths)) {
    return {
      orders: [ref(first)],
      weightOz: weighOrder(first).hundredths / 100,
      overWeight: true,
    };
  }

  const cart: GroupOrder[] = [];
  let hundredths = 0;
  for (const order of orders) {
    if (cart.length >= maxOrders) break;
    const weight = weighOrder(order).hundredths;
    if (!fits(hundredths + weight)) continue;
    cart.push(order);
    hundredths += weight;
  }
  return { orders: cart.map(ref), weightOz: hundredths / 100, overWeight: false };
}
