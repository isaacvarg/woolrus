import type {
  Box as BoxDto,
  PackLine,
  PackPackage,
  PackResult,
  PackView,
} from "@woolrus/contracts";
import type { DbTx, Prisma } from "@woolrus/db";
import { readBoxGroups } from "../boxes/groups";
import { type BoxWithUse, toBoxDto, toBoxDtoWithUse, withUse } from "../boxes/service";
import { unitOrders } from "../combine/queries";
import { notFound } from "../errors";
import { lotOrder, toLotDtos } from "../lumexia/lot-store";
import { lineAndPackageNoteCounts } from "../notes/targets";
import { type Actor, assertCan } from "../permissions";
import { activeQuantity, isWorkLine, type LineRow, lineInclude } from "../picking/service";
import { pickOrder } from "../picking/sort";
import { lineKey } from "../picking/unit-lines";
import { toNumber } from "../units";
import { toOrderDetails } from "../workflow/detail";
import { isFloorLine } from "../workflow/floor-lines";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { toAttributes } from "../workflow/queries";
import { loadCheckSettings, toCheckPackage, unitOf } from "./check-inputs";
import { type CheckSettings, evaluateChecks } from "./checks";
import { estimateWeightOz, type SuggestUnit, suggestBox } from "./suggest";

// What the pack screen reads (SPEC-packing "Reads"): lines with where their units are, packages
// with their estimate and suggestion, and what the packed gate still needs.

export type PackOptions = { now?: Date };

export const packageInclude = {
  box: true,
  items: {
    orderBy: [{ packedAt: "asc" }, { id: "asc" }],
    include: { lots: { orderBy: lotOrder } },
  },
} as const satisfies Prisma.PackageInclude;

export type PackageRow = Prisma.PackageGetPayload<{ include: typeof packageInclude }>;

/** A line the floor packs (`isFloorLine`). */
export const isPhysical = (row: LineRow) => isFloorLine(row);

/**
 * Lines of a combined order that pack as one card: picking's aggregated line (`lineKey`: product,
 * variation, line meta) with the same substitution, across members (SPEC-combined-orders
 * "Packing"): what went into the tote differs once one was swapped.
 */
export const productKey = (
  row: Pick<LineRow, "id" | "productId" | "variationId" | "attributes" | "substitutionNote">,
) => `${lineKey(row)}:${row.substitutionNote ?? ""}`;

function toPackPackage(
  pkg: PackageRow,
  names: Map<string, string>,
  chips: Map<string, string>,
  lotLines: Set<string>,
  noteCount: number,
  units: SuggestUnit[],
  boxes: BoxDto[],
  checkSettings: CheckSettings,
  requirePlacards: boolean,
): PackPackage {
  // The package's own box is in use by definition: this package uses it.
  const box = pkg.box ? toBoxDto(pkg.box, true) : null;
  const estimatedWeightOz = estimateWeightOz(units, box);
  const { lengthIn, widthIn, heightIn } = pkg;
  // A pallet gets no box suggestion: its size is typed, never chosen from the box list.
  const pallet = pkg.kind === "PALLET";
  return {
    id: pkg.id,
    number: pkg.number,
    kind: pkg.kind,
    box,
    dimensions:
      lengthIn && widthIn && heightIn
        ? {
            lengthIn: lengthIn.toNumber(),
            widthIn: widthIn.toNumber(),
            heightIn: heightIn.toNumber(),
          }
        : null,
    weightOz: toNumber(pkg.weightOz),
    overrideReason: pkg.weightOverrideReason,
    estimatedWeightOz,
    trips: evaluateChecks(toCheckPackage(pkg), units, checkSettings),
    suggestion: pallet ? { kind: "none" } : suggestBox(units, boxes),
    weightStale: pkg.weightStale,
    boxScanned: pkg.boxScanned,
    items: pkg.items.map((it) => ({
      orderItemId: it.orderItemId,
      name: names.get(it.orderItemId) ?? "",
      quantity: it.quantity,
      orderNumber: chips.get(it.orderItemId) ?? null,
      needsLot: lotLines.has(it.orderItemId),
      lots: toLotDtos(it.lots),
    })),
    units: pkg.items.reduce((sum, it) => sum + it.quantity, 0),
    noteCount,
    placard:
      pallet && requirePlacards
        ? { printedAt: pkg.placardPrintedAt, appliedAt: pkg.placardAppliedAt }
        : null,
  };
}

/**
 * Merges a combined order's lines of one product into one card (SPEC-combined-orders "Packing"):
 * counts summed, `id` the member line the next unit goes to, and each member line as an order chip.
 * `group` holds the lines in fill order, the lead's first.
 */
function mergeLines(group: PackLine[], numbers: Map<string, string>): PackLine {
  const [first] = group as [PackLine, ...PackLine[]];
  const next = group.find((l) => l.unassigned > 0) ?? first;
  const sum = (f: (l: PackLine) => number) => group.reduce((s, l) => s + f(l), 0);
  const packedIn = new Map<string, PackLine["packedIn"][number]>();
  for (const w of group.flatMap((l) => l.packedIn)) {
    const seen = packedIn.get(w.packageId);
    packedIn.set(w.packageId, seen ? { ...seen, quantity: seen.quantity + w.quantity } : w);
  }
  return {
    ...next,
    quantity: sum((l) => l.quantity),
    unassigned: sum((l) => l.unassigned),
    tooMany: sum((l) => l.tooMany),
    packedIn: [...packedIn.values()].toSorted((a, b) => a.number - b.number),
    noteCount: sum((l) => l.noteCount),
    orders: group.map((l) => ({
      orderItemId: l.id,
      orderNumber: numbers.get(l.id) ?? "",
      quantity: l.quantity,
      unassigned: l.unassigned,
    })),
  };
}

/**
 * The pack screen's data for one order, or for the combined order it is in: every member's lines,
 * the lead's packages, the active boxes and the gate's unmet list.
 */
async function readPack(
  tx: DbTx,
  orderId: string,
  { boxCounts }: { boxCounts: boolean },
): Promise<PackResult & { boxes: BoxDto[] }> {
  const unit = await unitOrders(tx, orderId);
  const grouped = unit.groupId !== null;
  const [rows, packages, notes, gate, boxRows, checkSettings, placardSettings, members] =
    await Promise.all([
      tx.orderItem.findMany({ where: { orderId: { in: unit.orderIds } }, include: lineInclude }),
      tx.package.findMany({
        where: { orderId: unit.leadId, discardedAt: null },
        include: packageInclude,
        orderBy: { number: "asc" },
      }),
      lineAndPackageNoteCounts(tx, unit.orderIds),
      loadGateSnapshot(tx, orderId),
      // Whether a box is in use is only shown on the screen's box list, not in a write's answer.
      tx.box.findMany({
        where: { archivedAt: null },
        orderBy: { name: "asc" },
        ...(boxCounts ? { include: withUse } : {}),
      }),
      loadCheckSettings(tx),
      tx.settings.findFirst({ select: { freightRequirePlacards: true } }),
      grouped
        ? tx.order.findMany({
            where: { id: { in: unit.orderIds } },
            select: { id: true, number: true },
          })
        : [],
    ]);
  const requirePlacards = placardSettings?.freightRequirePlacards ?? false;
  const boxes = boxRows.map((box) =>
    "_count" in box ? toBoxDtoWithUse(box as BoxWithUse) : toBoxDto(box),
  );
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const packedIn = new Map<string, PackLine["packedIn"]>();
  for (const pkg of packages) {
    for (const it of pkg.items) {
      const where = packedIn.get(it.orderItemId) ?? [];
      where.push({ packageId: pkg.id, number: pkg.number, quantity: it.quantity });
      packedIn.set(it.orderItemId, where);
    }
  }

  // A fully voided line still shows while units of it sit in a box: they must be unpacked.
  const shown = rows.filter((row) => isPhysical(row) && (isWorkLine(row) || packedIn.has(row.id)));
  // Pick order walks the shelves, so it needs each line's bin; the bin isn't part of the line.
  const sorted = pickOrder(
    shown.map((row) => ({
      id: row.id,
      name: row.name,
      sku: row.sku,
      binLocation: row.variation?.binLocation ?? row.product?.binLocation ?? null,
    })),
  );
  const perLine: PackLine[] = sorted.map(({ id }) => {
    const row = rowById.get(id) as LineRow;
    const active = activeQuantity(row);
    const where = packedIn.get(id) ?? [];
    const packed = where.reduce((sum, w) => sum + w.quantity, 0);
    return {
      id,
      name: row.name,
      sku: row.sku,
      imageUrl: row.imageUrl,
      attributes: toAttributes(row.attributes),
      substitutionNote: row.substitutionNote,
      quantity: active,
      unassigned: Math.max(active - packed, 0),
      tooMany: Math.max(packed - active, 0),
      packedIn: where,
      noteCount: notes.items.get(id) ?? 0,
      orders: [],
    };
  });

  // In a combined order every line carries its order's number, and one product is one card.
  const numberOf = new Map(members.map((m) => [m.id, m.number]));
  const chips = new Map(
    grouped ? rows.map((row) => [row.id, numberOf.get(row.orderId) ?? ""]) : [],
  );
  let lines = perLine;
  if (grouped) {
    const rank = new Map(unit.orderIds.map((id, i) => [id, i]));
    const rankOf = (l: PackLine) => rank.get((rowById.get(l.id) as LineRow).orderId) ?? 0;
    const byKey = new Map<string, PackLine[]>();
    for (const line of perLine) {
      const k = productKey(rowById.get(line.id) as LineRow);
      byKey.set(k, [...(byKey.get(k) ?? []), line]);
    }
    lines = [...byKey.values()].map((group) =>
      mergeLines(
        group.toSorted((a, b) => rankOf(a) - rankOf(b)),
        chips,
      ),
    );
  }

  const names = new Map(rows.map((row) => [row.id, row.name]));
  // The gate already read the lot rules live; the screen says the same thing it does.
  const lotLines = new Set(gate.lines.filter((l) => l.needsLot).map((l) => l.id));
  const unassigned = lines.flatMap((line) => {
    const row = rowById.get(line.id);
    return row && line.unassigned > 0 ? [unitOf(row, line.unassigned)] : [];
  });
  // Freight zones pack pallets (SPEC-zones "Pallets"): no box to suggest, and their own gate.
  const freight = gate.shippingMode === "FREIGHT";
  return {
    lines,
    suggestion: freight ? { kind: "none" } : suggestBox(unassigned, boxes),
    packages: packages.map((pkg) =>
      toPackPackage(
        pkg,
        names,
        chips,
        lotLines,
        notes.packages.get(pkg.id) ?? 0,
        pkg.items.flatMap((it) => {
          const row = rowById.get(it.orderItemId);
          return row ? [unitOf(row, it.quantity)] : [];
        }),
        boxes,
        checkSettings,
        requirePlacards,
      ),
    ),
    // Blocking trips are told apart, so the footer can offer approval instead of listing them.
    unmet: evaluateGate(freight ? "palletsPacked" : "packed", gate, { approved: true }),
    blocking: gate.packages.some((p) => p.trips.some((trip) => trip.mode === "BLOCK")),
    boxes,
  };
}

/** The lines and packages as every package write returns them, one round trip for both sides. */
export async function packResult(tx: DbTx, orderId: string): Promise<PackResult> {
  const { boxes: _boxes, ...result } = await readPack(tx, orderId, { boxCounts: false });
  return result;
}

/** The pack screen for one order. */
export async function getPackView(
  db: DbTx,
  actor: Actor,
  { orderId }: { orderId: string },
  { now = new Date() }: PackOptions = {},
): Promise<PackView> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { zone: { select: { shippingMode: true } } },
  });
  if (!order) throw notFound();

  const [[detail], result, boxGroups] = await Promise.all([
    toOrderDetails(db, [order], { now }),
    readPack(db, orderId, { boxCounts: true }),
    // The picker's sections (SPEC-packing A2), so the dialog needs no extra request.
    readBoxGroups(db),
  ]);
  if (!detail) throw notFound();
  return {
    order: detail,
    customerNote: order.customerNote,
    shippingMode: order.zone.shippingMode,
    ...result,
    boxGroups,
  };
}
