import type { PackCheckMode, Trip } from "@woolrus/contracts";
import type {
  DbTx,
  FreightBookingStatus,
  LabelStatus,
  PackageKind,
  PickStatus,
  Prisma,
  QaBoxConfirm,
  ShippingMode,
  StageOrder,
  WorkflowStatus,
} from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { unitOrders } from "../combine/queries";
import { notFound, type UnmetCondition } from "../errors";
import { placardsUnmet } from "../freight/gates";
import { type LotRuleSettings, lotRuleProductSelect, needsLot } from "../lumexia/needs-lot";
import { loadCheckSettings } from "../packing/check-inputs";
import { evaluateOrderTrips } from "../packing/trips";
import { boxConfirmRequired } from "../qa/box-confirm";
import { isFloorLine, isSoldAsLine } from "./floor-lines";
import type { GateKind } from "./machine";

// Stage-exit gates (SPEC-workflow "Gates"). They read only the database, never the client, and say
// exactly what's missing so the UI can show it.

/** A label that exists or may exist at the carrier: an order with one can't be cancelled or repacked. */
export const liveLabelStatuses: readonly LabelStatus[] = [
  "PURCHASING",
  "ACTIVE",
  "VOID_REQUESTED",
  "VOID_REJECTED",
];

export type GateLine = {
  id: string;
  name: string;
  quantity: number;
  /** Σ quantity of the line's voids that aren't undone. */
  voidedQuantity: number;
  /** Worked on the floor (`isFloorLine`): picked, packed and QA-verified. */
  floor: boolean;
  /** A kit's sold-as line (`isSoldAsLine`): its components are worked instead. Absent reads as no. */
  soldAs?: boolean;
  pickStatus: PickStatus;
  pickedQuantity: number;
  /** Its product needs a Lumexia lot, by the lot rules as they are now (SPEC-lumexia). */
  needsLot: boolean;
  /** Units QA confirmed on the line before packing (pick → QA → pack); absent reads as none. */
  qaVerifiedQuantity?: number;
};

export type GatePackage = {
  id: string;
  number: number;
  /** Absent reads as `BOX`, the only kind before zones (SPEC-zones "Pallets"). */
  kind?: PackageKind;
  hasBox: boolean;
  /** All three override dimensions are set. */
  hasDimensions: boolean;
  weightOz: number | null;
  /** The box's max weight; null for no box, no max, or custom dimensions. */
  maxWeightOz: number | null;
  /** The packer gave a reason for a weight above the max (FR-PACK-09). */
  hasOverrideReason: boolean;
  /** Saved trips (SPEC-packing A1) QA hasn't acknowledged yet. */
  unacknowledgedTrips: number;
  /** By `Settings.qaBoxConfirm`, read live; `boxConfirmed`: QA has. */
  boxConfirmRequired: boolean;
  boxConfirmed: boolean;
  /**
   * Its packing check trips, live with the current settings (SPEC-packing A1). Evaluated only while
   * the order is in Packing, the one place the packed gate is asked; empty otherwise.
   */
  trips: Trip[];
  /**
   * `lotUnits`: Σ the box line's lot quantities; once it has any lot, they cover every unit.
   * `wrongItemLots`: its lots Lumexia says are another item's (`WRONG_ITEM`), by number.
   */
  items: {
    orderItemId: string;
    quantity: number;
    qaVerified: boolean;
    lotUnits: number;
    wrongItemLots: string[];
  }[];
  /** Selected rate sets covering the package: a plan covers each package exactly once. */
  selectedRates: number;
  activeLabels: number;
  liveLabels: number;
};

export type GateSnapshot = {
  status: WorkflowStatus;
  lines: GateLine[];
  packages: GatePackage[];
  /** Open Critical issues on the order (FR-QA-05). */
  openCriticalIssues: number;
  /** The over max check's mode: `packageOverweight` applies only while it's on warn. */
  overMaxMode: PackCheckMode;
  /** The order's zone's shipping mode; absent reads as carrier labels. */
  shippingMode?: ShippingMode;
  /** The order's zone's stage order; absent reads as pick → pack → QA. */
  stageOrder?: StageOrder;
  /**
   * What freight's require-placards check still needs (`freight/gates.ts`). Asked only while a
   * freight order is in Packing, the one place the gate is asked; empty otherwise and by default.
   */
  freightUnmet?: UnmetCondition[];
  /**
   * The freight booking, read only while a freight order is Ready (the one place `freightBooked`
   * is asked); null when it has none. `complete`: carrier, cost and BOL are all set.
   */
  freightBooking?: {
    status: FreightBookingStatus;
    requoteNeeded: boolean;
    complete: boolean;
  } | null;
};

// Clamped: a store-sync quantity cut below the voided total mustn't read as a negative.
const activeQuantity = (line: GateLine) => Math.max(line.quantity - line.voidedQuantity, 0);

/**
 * At least one line, and every line voided down to nothing (FR-VOID-05). Lines off the floor count;
 * a kit's sold-as line doesn't (it's never voided itself), so voiding all its components is enough.
 */
export const isAllVoided = (
  lines: readonly Pick<GateLine, "quantity" | "voidedQuantity" | "soldAs">[],
) => {
  const voidable = lines.filter((l) => !l.soldAs);
  return (
    voidable.length > 0 && voidable.every((l) => Math.max(l.quantity - l.voidedQuantity, 0) === 0)
  );
};

const allVoidedCondition = (snap: GateSnapshot): UnmetCondition[] =>
  isAllVoided(snap.lines)
    ? [{ messageKey: "errors.workflow.allVoided" as ErrorCode, params: {} }]
    : [];

/** Floor lines (`isFloorLine`) with something left after voids. */
const workLines = (snap: GateSnapshot) =>
  snap.lines.filter((l) => l.floor && activeQuantity(l) > 0);

const unmet = (key: string, params: UnmetCondition["params"] = {}): UnmetCondition => ({
  messageKey: `errors.workflow.gate.${key}` as ErrorCode,
  params,
});

function picked(snap: GateSnapshot): UnmetCondition[] {
  const lines = workLines(snap).flatMap((l) => {
    if (l.pickStatus === "PENDING") return [unmet("lineNotPicked", { line: l.name })];
    if (l.pickStatus === "OUT_OF_STOCK") return [unmet("lineOutOfStock", { line: l.name })];
    const expected = activeQuantity(l);
    return l.pickedQuantity === expected
      ? []
      : [unmet("linePickedQuantity", { line: l.name, picked: l.pickedQuantity, expected })];
  });
  return [...allVoidedCondition(snap), ...lines];
}

function packed(snap: GateSnapshot, { approved }: GateOptions): UnmetCondition[] {
  const packedQty = new Map<string, number>();
  for (const p of snap.packages) {
    for (const it of p.items)
      packedQty.set(it.orderItemId, (packedQty.get(it.orderItemId) ?? 0) + it.quantity);
  }

  // Over-packing is checked on fully voided lines too: units in a box for a voided line are wrong.
  const lines = snap.lines
    .filter((l) => l.floor)
    .flatMap((l) => {
      const expected = activeQuantity(l);
      const qty = packedQty.get(l.id) ?? 0;
      if (qty > expected) return [unmet("lineOverPacked", { line: l.name, packed: qty, expected })];
      if (qty < expected)
        return [unmet("lineUnderPacked", { line: l.name, packed: qty, expected })];
      return [];
    });

  const packages = snap.packages.flatMap((p) => [
    ...(p.items.length === 0 ? [unmet("packageEmpty", { package: p.number })] : []),
    ...(!p.hasBox && !p.hasDimensions ? [unmet("packageNoBox", { package: p.number })] : []),
    // A move out of a freight zone keeps its pallets; parcel rates and labels can't take them.
    ...(snap.shippingMode !== "FREIGHT" && p.kind === "PALLET"
      ? [unmet("packageNotBox", { package: p.number })]
      : []),
    ...(p.weightOz === null ? [unmet("packageNoWeight", { package: p.number })] : []),
    // Only reachable if the box's max was lowered, or the box changed, under an existing weight.
    // On block the OVER_MAX trip stands in for it, and an approval, not a reason, lets it through.
    ...(snap.overMaxMode === "WARN" &&
    p.weightOz !== null &&
    p.maxWeightOz !== null &&
    p.weightOz > p.maxWeightOz &&
    !p.hasOverrideReason
      ? [unmet("packageOverweight", { package: p.number, maxOz: p.maxWeightOz })]
      : []),
    ...(approved
      ? []
      : p.trips
          .filter((trip) => trip.mode === "BLOCK")
          .map((trip) => unmet("packCheckBlocked", { package: p.number, check: trip.check }))),
  ]);

  // Any lot satisfies it, whatever Lumexia later says: validation never blocks Packing (SPEC-lumexia
  // decision 5). Rules are read live, so switching a type on affects an order already in Packing.
  const lotLines = new Map(snap.lines.filter((l) => l.needsLot).map((l) => [l.id, l.name]));
  const lots = snap.packages.flatMap((p) =>
    p.items.flatMap((it) => {
      const line = lotLines.get(it.orderItemId);
      return line !== undefined && it.lotUnits === 0
        ? [unmet("lotMissing", { line, package: p.number })]
        : [];
    }),
  );

  return [...allVoidedCondition(snap), ...lines, ...packages, ...lots];
}

/**
 * Freight packing (SPEC-zones "Gates"): packed, and every live package a pallet with all three
 * dimensions and a weight, plus freight's require-placards check.
 * In pick → QA → pack, Packing is the last stage, so it also refuses what QA would have refused
 * after packing: a lot for another item (lots are scanned while packing) and an open Critical issue.
 */
function palletsPacked(snap: GateSnapshot, options: GateOptions): UnmetCondition[] {
  const pallets = snap.packages.flatMap((p) => {
    if (p.kind !== "PALLET") return [unmet("packageNotPallet", { package: p.number })];
    return p.hasDimensions ? [] : [unmet("palletNoDimensions", { package: p.number })];
  });
  const last =
    snap.stageOrder === "PICK_QA_PACK" ? [...wrongItemLots(snap), ...critical(snap)] : [];
  return [...packed(snap, options), ...pallets, ...last, ...(snap.freightUnmet ?? [])];
}

/** Freight QA (SPEC-zones "Gates"): verified, items checked per package, with no rates or labels. */
function verifiedNoLabels(snap: GateSnapshot): UnmetCondition[] {
  const labelKeys = ["packageNoRate", "packageNoLabel"].map((k) => `errors.workflow.gate.${k}`);
  return verified(snap).filter((u) => !labelKeys.includes(u.messageKey));
}

/**
 * QA before packing (SPEC-zones "Gates"): every active floor line verified up to its picked
 * units, and no Critical issue open. There are no packages yet, so no packing check applies.
 */
function itemsVerified(snap: GateSnapshot): UnmetCondition[] {
  const lines = workLines(snap).flatMap((l) => {
    const verified = l.qaVerifiedQuantity ?? 0;
    return verified === l.pickedQuantity
      ? []
      : [unmet("lineNotVerified", { line: l.name, verified, expected: l.pickedQuantity })];
  });
  return [...allVoidedCondition(snap), ...lines, ...critical(snap)];
}

function verified(snap: GateSnapshot): UnmetCondition[] {
  if (snap.packages.length === 0) return [...allVoidedCondition(snap), unmet("noPackages")];
  const conditions = snap.packages.flatMap((p) => {
    const unverified = p.items.filter((it) => !it.qaVerified).length;
    return [
      ...(unverified > 0
        ? [unmet("packageNotVerified", { package: p.number, count: unverified })]
        : []),
      ...(p.selectedRates !== 1 ? [unmet("packageNoRate", { package: p.number })] : []),
      ...(p.activeLabels !== 1 ? [unmet("packageNoLabel", { package: p.number })] : []),
      ...(p.unacknowledgedTrips > 0
        ? [unmet("packCheckUnacknowledged", { package: p.number, count: p.unacknowledgedTrips })]
        : []),
      ...(p.boxConfirmRequired && !p.boxConfirmed
        ? [unmet("packageBoxUnconfirmed", { package: p.number })]
        : []),
    ];
  });
  return [...allVoidedCondition(snap), ...conditions, ...wrongItemLots(snap), ...critical(snap)];
}

/**
 * A lot for another item is a mix-up, so it blocks the label (SPEC-lumexia decision 6), or Ready
 * when nothing comes after packing. NOT_FOUND and UNVERIFIED only warn on the QA screen.
 */
function wrongItemLots(snap: GateSnapshot): UnmetCondition[] {
  const lineName = new Map(snap.lines.map((l) => [l.id, l.name]));
  return snap.packages.flatMap((p) =>
    p.items.flatMap((it) =>
      it.wrongItemLots.map((lotNumber) =>
        unmet("lotWrongItem", {
          line: lineName.get(it.orderItemId) ?? "",
          package: p.number,
          lotNumber,
        }),
      ),
    ),
  );
}

function critical(snap: GateSnapshot): UnmetCondition[] {
  return snap.openCriticalIssues > 0
    ? [unmet("criticalIssueOpen", { count: snap.openCriticalIssues })]
    : [];
}

function shippable(snap: GateSnapshot): UnmetCondition[] {
  return [
    ...(snap.status !== "READY" ? [unmet("notReady")] : []),
    ...(snap.packages.length === 0 ? [unmet("noPackages")] : []),
    ...snap.packages
      .filter((p) => p.activeLabels === 0)
      .map((p) => unmet("packageNoLabel", { package: p.number })),
  ];
}

/** SPEC-freight "Picked up": booked with carrier, cost and BOL, and no re-quote pending. */
function freightBooked(snap: GateSnapshot): UnmetCondition[] {
  if (snap.status !== "READY") return [unmet("notReady")];
  const booking = snap.freightBooking;
  if (booking?.requoteNeeded) return [unmet("freightRequoteNeeded")];
  if (booking?.status !== "BOOKED" || !booking.complete) return [unmet("freightNotBooked")];
  return [];
}

function noLiveLabels(snap: GateSnapshot): UnmetCondition[] {
  return snap.packages
    .filter((p) => p.liveLabels > 0)
    .map((p) => unmet("packageLiveLabel", { package: p.number }));
}

export type GateOptions = {
  /**
   * The move carries a verified approval (SPEC-packing A1), which lets blocking packing check trips
   * through. Every other condition still applies.
   */
  approved?: boolean;
};

const gates: Record<GateKind, (snap: GateSnapshot, options: GateOptions) => UnmetCondition[]> = {
  picked,
  packed,
  verified,
  shippable,
  noLiveLabels,
  palletsPacked,
  verifiedNoLabels,
  itemsVerified,
  freightBooked,
};

/** The conditions `kind` still needs; empty when the gate is met. */
export function evaluateGate(
  kind: GateKind,
  snap: GateSnapshot,
  options: GateOptions = {},
): UnmetCondition[] {
  return gates[kind](snap, options);
}

type GateSettings = LotRuleSettings & { qaBoxConfirm: QaBoxConfirm };

const defaultGateSettings: GateSettings = {
  qaBoxConfirm: "WHEN_TRIPPED",
  lumexiaLotItemTypeIds: [],
  lumexiaLotProcurementTypeIds: [],
  lumexiaLotInventoryTypeIds: [],
};

/**
 * The lot rules and QA box confirmation, read straight from the Settings row: `loadSettings`
 * would make the gates import settings/service, which imports this module back through sync and
 * carriers.
 */
async function gateSettings(tx: DbTx): Promise<GateSettings> {
  const row = await tx.settings.findFirst({
    select: {
      lumexiaLotItemTypeIds: true,
      lumexiaLotProcurementTypeIds: true,
      lumexiaLotInventoryTypeIds: true,
      qaBoxConfirm: true,
    },
  });
  return row ?? defaultGateSettings;
}

const snapshotItemSelect = {
  id: true,
  name: true,
  kitId: true,
  quantity: true,
  pickStatus: true,
  pickedQuantity: true,
  qaVerifiedQuantity: true,
  product: { select: lotRuleProductSelect },
  voids: { where: { undoneAt: null }, select: { quantity: true } },
} satisfies Prisma.OrderItemSelect;

const snapshotPackageSelect = {
  id: true,
  number: true,
  kind: true,
  boxId: true,
  lengthIn: true,
  widthIn: true,
  heightIn: true,
  weightOz: true,
  weightOverrideReason: true,
  boxConfirmedAt: true,
  box: { select: { maxWeightOz: true } },
  checkTrips: { select: { acknowledgedAt: true } },
  items: {
    orderBy: { packedAt: "asc" },
    select: {
      orderItemId: true,
      quantity: true,
      qaVerifiedAt: true,
      lots: {
        orderBy: { position: "asc" },
        select: { quantity: true, status: true, lotNumber: true, lumexiaLotId: true },
      },
    },
  },
  // SPEC-shipment-plans "QA": the rate sets with a selected rate covering the package, and its live
  // labels through their links.
  rateSets: {
    where: { rateSet: { rates: { some: { selected: true } } } },
    select: { rateSetId: true },
  },
  labelLinks: { where: { live: true }, select: { label: { select: { status: true } } } },
} satisfies Prisma.PackageSelect;

/**
 * Reads what the gates need, inside the transition's transaction. For an order in a combined order
 * it is the group's snapshot (SPEC-combined-orders "Group-aware workflow"): every member's lines,
 * the lead's packages and every member's open critical issues, so the gates judge the group.
 */
export async function loadGateSnapshot(tx: DbTx, orderId: string): Promise<GateSnapshot> {
  const target = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, zone: { select: { shippingMode: true, stageOrder: true } } },
  });
  if (!target) throw notFound();
  const unit = await unitOrders(tx, orderId);
  const rank = new Map(unit.orderIds.map((id, i) => [id, i]));
  const [items, packages] = await Promise.all([
    tx.orderItem.findMany({
      where: { orderId: { in: unit.orderIds } },
      orderBy: { createdAt: "asc" },
      select: { ...snapshotItemSelect, orderId: true },
    }),
    tx.package.findMany({
      where: { orderId: unit.leadId, discardedAt: null },
      orderBy: { number: "asc" },
      select: snapshotPackageSelect,
    }),
  ]);
  const order = {
    ...target,
    // Member by member, lead first, as the floor lists them.
    items: items.toSorted((a, b) => (rank.get(a.orderId) ?? 0) - (rank.get(b.orderId) ?? 0)),
    packages,
  };
  const shippingMode = order.zone.shippingMode;
  const asksPlacards = order.status === "PACKING" && shippingMode === "FREIGHT";
  const readsBooking = order.status === "READY" && shippingMode === "FREIGHT";
  const [openCriticalIssues, settings, checkSettings, trips, freightUnmet, booking] =
    await Promise.all([
      tx.qualityIssue.count({
        where: { orderId: { in: unit.orderIds }, status: "OPEN", severity: "CRITICAL" },
      }),
      gateSettings(tx),
      loadCheckSettings(tx),
      // Only Packing asks the packed gate, so other stages skip the extra reads.
      order.status === "PACKING" ? evaluateOrderTrips(tx, orderId) : [],
      asksPlacards ? placardsUnmet(tx, orderId) : [],
      readsBooking
        ? tx.freightBooking.findUnique({
            where: { orderId },
            select: {
              status: true,
              requoteNeeded: true,
              carrierId: true,
              costCents: true,
              bolNumber: true,
            },
          })
        : null,
    ]);
  const tripsOf = new Map(trips.map((p) => [p.packageId, p.trips]));

  return {
    status: order.status,
    openCriticalIssues,
    overMaxMode: checkSettings.packCheckOverMax,
    shippingMode,
    stageOrder: order.zone.stageOrder,
    freightUnmet,
    ...(readsBooking
      ? {
          freightBooking: booking && {
            status: booking.status,
            requoteNeeded: booking.requoteNeeded,
            complete:
              booking.carrierId !== null && booking.costCents !== null && !!booking.bolNumber,
          },
        }
      : {}),
    lines: order.items.map((it) => ({
      id: it.id,
      name: it.name,
      quantity: it.quantity,
      voidedQuantity: it.voids.reduce((sum, v) => sum + v.quantity, 0),
      floor: isFloorLine(it),
      soldAs: isSoldAsLine(it),
      pickStatus: it.pickStatus,
      pickedQuantity: it.pickedQuantity,
      // Variations use their parent product's link (SPEC-lumexia decision 4).
      // A sold-as line is never packed, so only its components can need a lot (SPEC-kits "Lots").
      needsLot: it.product && !isSoldAsLine(it) ? needsLot(it.product, settings) : false,
      qaVerifiedQuantity: it.qaVerifiedQuantity,
    })),
    packages: order.packages.map((p) => ({
      id: p.id,
      number: p.number,
      // Only pallets say so: an absent kind is a box, as before zones.
      ...(p.kind === "PALLET" ? { kind: p.kind } : {}),
      hasBox: p.boxId !== null,
      hasDimensions: p.lengthIn !== null && p.widthIn !== null && p.heightIn !== null,
      weightOz: p.weightOz === null ? null : p.weightOz.toNumber(),
      maxWeightOz: p.box?.maxWeightOz?.toNumber() ?? null,
      hasOverrideReason: p.weightOverrideReason !== null,
      trips: tripsOf.get(p.id) ?? [],
      unacknowledgedTrips: p.checkTrips.filter((t) => t.acknowledgedAt === null).length,
      boxConfirmRequired: boxConfirmRequired(settings.qaBoxConfirm, p.checkTrips.length),
      boxConfirmed: p.boxConfirmedAt !== null,
      items: p.items.map((it) => ({
        orderItemId: it.orderItemId,
        quantity: it.quantity,
        qaVerified: it.qaVerifiedAt !== null,
        lotUnits: it.lots.reduce((sum, l) => sum + l.quantity, 0),
        // A QR lot Lumexia resolved has its number filled in; the id is the fallback.
        wrongItemLots: it.lots
          .filter((l) => l.status === "WRONG_ITEM")
          .map((l) => l.lotNumber ?? l.lumexiaLotId ?? ""),
      })),
      selectedRates: p.rateSets.length,
      activeLabels: p.labelLinks.filter((l) => l.label.status === "ACTIVE").length,
      liveLabels: p.labelLinks.length,
    })),
  };
}
