import type { PickLine, PickLinePart, PickStatus } from "@woolrus/contracts";
import type { DbTx, Prisma } from "@woolrus/db";
import { unitOrders } from "../combine/queries";
import { lineAndPackageNoteCounts } from "../notes/targets";
import { displayName } from "../workflow/people";
import { toAttributes } from "../workflow/queries";
import { type LineRow, lineInclude } from "./lines";
import { pickOrder } from "./sort";

// A combined order's pick lines (SPEC-combined-orders "Picking"): every member's lines, the same
// product and variation across members made one aggregated line whose parts are the member lines in
// fill order (lead first, then by order date). Kept apart from service.ts so the pick view, the line
// writes and scan read a group the same way.

export const unitLineInclude = {
  ...lineInclude,
  order: { select: { number: true } },
} as const satisfies Prisma.OrderItemInclude;

export type UnitRow = Prisma.OrderItemGetPayload<{ include: typeof unitLineInclude }>;

/** The orders one pick screen spans and their lines, in fill order. `groupId` null for an order alone. */
export type PickUnit = { groupId: string | null; orderIds: string[]; rows: UnitRow[] };

export async function loadPickUnit(tx: DbTx, orderId: string): Promise<PickUnit> {
  const { groupId, orderIds } = await unitOrders(tx, orderId);
  const rows = await tx.orderItem.findMany({
    where: { orderId: { in: orderIds } },
    include: unitLineInclude,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const rank = new Map(orderIds.map((id, i) => [id, i]));
  // Stable: within one order, lines keep their creation order.
  rows.sort((a, b) => (rank.get(a.orderId) ?? 0) - (rank.get(b.orderId) ?? 0));
  return { groupId, orderIds, rows };
}

/**
 * Lines of a combined order that are one aggregated line, in picking and packing alike: the same
 * product, variation and line meta (colour, monogram: Woo's line attributes, in their order). A line
 * without a product stands alone. Packing also keeps a substitution apart (`productKey`); picking
 * doesn't, since a member's swap is part of the shared line's state.
 */
export const lineKey = (row: Pick<LineRow, "id" | "productId" | "variationId" | "attributes">) =>
  row.productId
    ? `${row.productId}:${row.variationId ?? ""}:${JSON.stringify(
        toAttributes(row.attributes).map((a) => [a.name, a.option]),
      )}`
    : `item:${row.id}`;

const activeOf = (row: LineRow) =>
  Math.max(row.quantity - row.voids.reduce((sum, v) => sum + v.quantity, 0), 0);
const isWork = (row: LineRow) => (row.product?.physical ?? true) && activeOf(row) > 0;
const done = (status: PickStatus) => status === "PICKED" || status === "SUBSTITUTED";

/** The work lines grouped into aggregated lines, each in fill order, the lines in pick order. */
export function aggregateLines(rows: readonly UnitRow[]): UnitRow[][] {
  const byKey = new Map<string, UnitRow[]>();
  for (const row of rows.filter(isWork)) {
    const key = lineKey(row);
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  const groups = [...byKey.values()].map((parts) => {
    const first = parts[0] as UnitRow;
    return {
      parts,
      id: first.id,
      name: first.name,
      sku: first.sku,
      binLocation: first.variation?.binLocation ?? first.product?.binLocation ?? null,
    };
  });
  return pickOrder(groups).map((g) => g.parts);
}

/** The aggregated line containing `itemId`, in fill order; just that line when it shares with none. */
export function partsOf(unit: PickUnit, itemId: string): UnitRow[] {
  return aggregateLines(unit.rows).find((parts) => parts.some((p) => p.id === itemId)) ?? [];
}

/** Every part done: done (Substituted if any was); else Out of Stock if any is; else Pending. */
function aggregateStatus(parts: readonly UnitRow[]): PickStatus {
  if (parts.every((p) => done(p.pickStatus))) {
    return parts.some((p) => p.pickStatus === "SUBSTITUTED") ? "SUBSTITUTED" : "PICKED";
  }
  return parts.some((p) => p.pickStatus === "OUT_OF_STOCK") ? "OUT_OF_STOCK" : "PENDING";
}

export function toUnitPickLine(parts: readonly UnitRow[], notes: Map<string, number>): PickLine {
  const first = parts[0] as UnitRow;
  const last = parts
    .filter((p) => p.pickedAt)
    .toSorted((a, b) => (b.pickedAt?.getTime() ?? 0) - (a.pickedAt?.getTime() ?? 0))[0];
  const swaps = [
    ...new Set(parts.flatMap((p) => (p.substitutionNote ? [p.substitutionNote] : []))),
  ];
  return {
    id: first.id,
    name: first.name,
    sku: first.sku,
    imageUrl: first.imageUrl,
    attributes: toAttributes(first.attributes),
    binLocation: first.variation?.binLocation ?? first.product?.binLocation ?? null,
    quantity: parts.reduce((sum, p) => sum + activeOf(p), 0),
    pickedQuantity: parts.reduce((sum, p) => sum + p.pickedQuantity, 0),
    pickStatus: aggregateStatus(parts),
    substitutionNote: swaps.length > 0 ? swaps.join("; ") : null,
    pickedBy: last?.pickedBy ? { name: displayName(last.pickedBy) } : null,
    pickedAt: last?.pickedAt ?? null,
    noteCount: parts.reduce((sum, p) => sum + (notes.get(p.id) ?? 0), 0),
    parts: parts.map(
      (p): PickLinePart => ({
        itemId: p.id,
        orderId: p.orderId,
        number: p.order.number,
        quantity: activeOf(p),
        pickedQuantity: p.pickedQuantity,
        pickStatus: p.pickStatus,
      }),
    ),
  };
}

/** Line note counts across every order of the unit. */
export async function unitNoteCounts(tx: DbTx, unit: PickUnit): Promise<Map<string, number>> {
  const counts = await Promise.all(unit.orderIds.map((id) => lineAndPackageNoteCounts(tx, id)));
  return new Map(counts.flatMap((c) => [...c.items]));
}

/** A combined order's pick lines, in pick order, with its done/total counts. */
export async function unitPickLines(
  tx: DbTx,
  unit: PickUnit,
): Promise<{ lines: PickLine[]; done: number; total: number }> {
  const notes = await unitNoteCounts(tx, unit);
  const lines = aggregateLines(unit.rows).map((parts) => toUnitPickLine(parts, notes));
  return { lines, done: lines.filter((l) => done(l.pickStatus)).length, total: lines.length };
}
