import type {
  QaLabel,
  QaPackage,
  QaPurchase,
  QaResult,
  QaRow,
  QaTrip,
  QaView,
  Trip,
} from "@woolrus/contracts";
import type { DbTx, Prisma } from "@woolrus/db";
import { cheapestPurchasable } from "../carriers/compare";
import { quoteOnlyProviders } from "../carriers/rates";
import { unitOrders } from "../combine/queries";
import { notFound } from "../errors";
import { openCriticalIssues } from "../exceptions/queries";
import { lotOrder, toLotDtos } from "../lumexia/lot-store";
import { lineAndPackageNoteCounts } from "../notes/targets";
import { type Actor, assertCan } from "../permissions";
import { toNumber } from "../units";
import { toOrderDetails } from "../workflow/detail";
import { orderFlow } from "../workflow/flow";
import { evaluateGate, type GateSnapshot, loadGateSnapshot } from "../workflow/gates";
import { displayName, nameFields } from "../workflow/people";
import { toAttributes } from "../workflow/queries";
import { purchaseConditions } from "./complete";

// What the QA screen reads (SPEC-qa "Reads"): each package's rows with their verified quantity,
// its label, the open critical issues and what still stops the order leaving QA.

export type QaOptions = { now?: Date };

const packageInclude = {
  box: {
    select: {
      name: true,
      lengthIn: true,
      widthIn: true,
      heightIn: true,
      outerLengthIn: true,
      outerWidthIn: true,
      outerHeightIn: true,
    },
  },
  boxConfirmedBy: { select: nameFields },
  checkTrips: {
    orderBy: { check: "asc" },
    include: {
      acknowledgedBy: { select: nameFields },
      approval: { include: { approvedBy: { select: nameFields } } },
    },
  },
  items: {
    orderBy: [{ packedAt: "asc" }, { id: "asc" }],
    include: {
      packedBy: { select: nameFields },
      qaVerifiedBy: { select: nameFields },
      lots: { orderBy: lotOrder },
      orderItem: {
        include: { pickedBy: { select: nameFields }, order: { select: { number: true } } },
      },
    },
  },
  rates: {
    orderBy: [{ amountCents: "asc" }, { id: "asc" }],
    include: { service: { select: { label: true } } },
  },
  labels: { orderBy: { createdAt: "desc" }, include: { purchasedBy: { select: nameFields } } },
} as const satisfies Prisma.PackageInclude;

type LabelRow = Prisma.PackageGetPayload<{ include: typeof packageInclude }>["labels"][number];

const live = new Set(["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"]);

const toLabel = (label: LabelRow): QaLabel => ({
  id: label.id,
  status: label.status,
  trackingNumber: label.trackingNumber,
  carrierCode: label.carrierCode,
  serviceCode: label.serviceCode,
  costCents: label.costCents,
  quotedAmountCents: label.quotedAmountCents,
  error: label.error,
  purchasedBy: label.purchasedBy ? displayName(label.purchasedBy) : null,
  purchasedAt: label.purchasedAt,
});

type TripRow = Prisma.PackageGetPayload<{
  include: typeof packageInclude;
}>["checkTrips"][number];

type ForcedMove = { at: Date; reason: string; by: string | null };

/**
 * An Admin's force-status moves into QA from Packing, or from a hold placed in Packing: they save
 * trips without an approval. Each is matched to its rows by time, as `transition` writes both at
 * one `now`.
 */
async function forcedIntoQa(tx: DbTx, orderId: string): Promise<ForcedMove[]> {
  const events = await tx.orderStageEvent.findMany({
    // Only force-status gives a reason for these moves; completing packing and resume never do.
    where: {
      orderId,
      fromStatus: { in: ["PACKING", "ON_HOLD"] },
      toStatus: "QA",
      reason: { not: null },
    },
    include: { actor: { select: nameFields } },
  });
  return events.map((e) => ({
    at: e.at,
    reason: e.reason ?? "",
    by: e.actor ? displayName(e.actor) : null,
  }));
}

type Sized = {
  lengthIn: Prisma.Decimal | null;
  widthIn: Prisma.Decimal | null;
  heightIn: Prisma.Decimal | null;
};

const sizeOf = ({ lengthIn, widthIn, heightIn }: Sized) =>
  lengthIn && widthIn && heightIn
    ? { lengthIn: lengthIn.toNumber(), widthIn: widthIn.toNumber(), heightIn: heightIn.toNumber() }
    : null;

function toQaTrip(row: TripRow, forced: readonly ForcedMove[]): QaTrip {
  // The trip and the stage event were written by the same move, with the same timestamp.
  const move = forced.find((m) => m.at.getTime() === row.createdAt.getTime());
  return {
    id: row.id,
    // Written from `evaluateChecks`' own output, so the details fit the contract.
    trip: { check: row.check, mode: row.mode, details: row.details } as Trip,
    approval: row.approval
      ? {
          approver: displayName(row.approval.approvedBy),
          reason: row.approval.reason,
          at: row.approval.createdAt,
        }
      : null,
    forced: move && !row.approval ? move : null,
    acknowledgedBy: row.acknowledgedBy ? displayName(row.acknowledgedBy) : null,
    acknowledgedAt: row.acknowledgedAt,
  };
}

function purchaseState(packages: Prisma.PackageGetPayload<{ include: typeof packageInclude }>[]) {
  const labelsOf = (p: (typeof packages)[number]) => p.labels;
  const all = packages.flatMap(labelsOf);
  if (all.some((l) => l.status === "PURCHASING")) {
    const bought = packages.filter((p) => p.labels.some((l) => l.status === "ACTIVE")).length;
    return { kind: "purchasing", bought, total: packages.length } satisfies QaPurchase;
  }
  const failed = packages
    .filter(
      (p) => !p.labels.some((l) => live.has(l.status)) && p.labels[0]?.status === "PURCHASE_FAILED",
    )
    .map((p) => p.number);
  return failed.length > 0
    ? ({ kind: "failed", packages: failed } satisfies QaPurchase)
    : ({ kind: "idle" } satisfies QaPurchase);
}

/** The lines QA verifies before packing: physical, with something left after voids. */
export const verifiableLines = (gate: GateSnapshot) =>
  gate.lines.filter((l) => l.physical && l.quantity - l.voidedQuantity > 0);

/** QA before packing: one row per verifiable line, its units the ones picked. */
async function lineRows(
  tx: DbTx,
  gate: GateSnapshot,
  issueFor: (orderItemId: string) => string | null,
  chip: (number: string) => string | null,
): Promise<QaRow[]> {
  const ids = verifiableLines(gate).map((l) => l.id);
  const items = await tx.orderItem.findMany({
    where: { id: { in: ids } },
    orderBy: { createdAt: "asc" },
    include: {
      pickedBy: { select: nameFields },
      qaVerifiedBy: { select: nameFields },
      order: { select: { number: true } },
    },
  });
  const lotLines = new Set(gate.lines.filter((l) => l.needsLot).map((l) => l.id));
  return items.map((it) => ({
    id: it.id,
    orderItemId: it.id,
    name: it.name,
    sku: it.sku,
    imageUrl: it.imageUrl,
    attributes: toAttributes(it.attributes),
    quantity: it.pickedQuantity,
    verifiedQuantity: it.qaVerifiedQuantity,
    verifiedBy: it.qaVerifiedBy ? displayName(it.qaVerifiedBy) : null,
    verifiedAt: it.qaVerifiedAt,
    pickedBy: it.pickedBy ? displayName(it.pickedBy) : null,
    packedBy: null,
    criticalIssueId: issueFor(it.id),
    // Lots are captured at packing, after QA, and checked by the packed gate there.
    needsLot: lotLines.has(it.id),
    lots: [],
    orderNumber: chip(it.order.number),
  }));
}

/**
 * The packages and gate as every QA write returns them. A combined order's are the lead's shared
 * packages, every member's lines and issues, and each row names its order (SPEC-combined-orders).
 */
export async function qaResult(
  tx: DbTx,
  orderId: string,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  const unit = await unitOrders(tx, orderId);
  const [packages, issues, notes, gate, quoteOnly, forcedMoves, flow] = await Promise.all([
    tx.package.findMany({
      where: { orderId: unit.leadId, discardedAt: null },
      include: packageInclude,
      orderBy: { number: "asc" },
    }),
    openCriticalIssues(tx, unit.orderIds),
    lineAndPackageNoteCounts(tx, unit.orderIds),
    loadGateSnapshot(tx, orderId),
    quoteOnlyProviders(tx),
    forcedIntoQa(tx, unit.leadId),
    orderFlow(tx, orderId),
  ]);
  const chip = (number: string) => (unit.groupId ? number : null);
  const qaFirst = flow.stageOrder === "PICK_QA_PACK";

  // The gate already read the lot rules for each line.
  const lotLines = new Set(gate.lines.filter((l) => l.needsLot).map((l) => l.id));
  const issueFor = (pkgId: string, orderItemId: string) =>
    issues.find((i) => i.orderItemId === orderItemId || i.packageId === pkgId)?.id ?? null;

  const view: QaPackage[] = packages.map((pkg) => {
    const rate = pkg.rates.find((r) => r.selected);
    const cheapest = cheapestPurchasable(pkg.rates, quoteOnly);
    const label = pkg.labels.find((l) => live.has(l.status)) ?? pkg.labels[0];
    return {
      id: pkg.id,
      number: pkg.number,
      kind: pkg.kind,
      boxName: pkg.box?.name ?? null,
      weightOz: toNumber(pkg.weightOz),
      dimensions: sizeOf(pkg.box ?? pkg),
      outerDimensions: pkg.box
        ? sizeOf({
            lengthIn: pkg.box.outerLengthIn ?? pkg.box.lengthIn,
            widthIn: pkg.box.outerWidthIn ?? pkg.box.widthIn,
            heightIn: pkg.box.outerHeightIn ?? pkg.box.heightIn,
          })
        : sizeOf(pkg),
      trips: pkg.checkTrips.map((row) => toQaTrip(row, forcedMoves)),
      boxConfirmRequired: gate.packages.find((p) => p.id === pkg.id)?.boxConfirmRequired ?? false,
      boxConfirmed: pkg.boxConfirmedAt
        ? {
            by: pkg.boxConfirmedBy ? displayName(pkg.boxConfirmedBy) : null,
            at: pkg.boxConfirmedAt,
          }
        : null,
      rows: pkg.items.map((it) => ({
        id: it.id,
        orderItemId: it.orderItemId,
        name: it.orderItem.name,
        sku: it.orderItem.sku,
        imageUrl: it.orderItem.imageUrl,
        attributes: toAttributes(it.orderItem.attributes),
        quantity: it.quantity,
        verifiedQuantity: it.qaVerifiedQuantity,
        verifiedBy: it.qaVerifiedBy ? displayName(it.qaVerifiedBy) : null,
        verifiedAt: it.qaVerifiedAt,
        pickedBy: it.orderItem.pickedBy ? displayName(it.orderItem.pickedBy) : null,
        packedBy: it.packedBy ? displayName(it.packedBy) : null,
        criticalIssueId: issueFor(pkg.id, it.orderItemId),
        needsLot: lotLines.has(it.orderItemId),
        lots: toLotDtos(it.lots),
        orderNumber: chip(it.orderItem.order.number),
      })),
      label: label ? toLabel(label) : null,
      rates: pkg.rates.map((r) => ({
        id: r.id,
        carrierCode: r.carrierCode,
        serviceName: r.service.label ?? r.serviceName,
        amountCents: r.amountCents,
        deliveryDays: r.deliveryDays,
        selected: r.selected,
        expired: r.expiresAt !== null && r.expiresAt <= now,
        quoteOnly: quoteOnly.has(r.provider),
        cheapest: r === cheapest,
      })),
      selectedRate: rate
        ? {
            carrierCode: rate.carrierCode,
            serviceName: rate.service.label ?? rate.serviceName,
            amountCents: rate.amountCents,
            reason: rate.selectionReason,
            note: rate.selectionNote,
          }
        : null,
      noteCount: notes.packages.get(pkg.id) ?? 0,
    };
  });

  const lineIssue = (orderItemId: string) =>
    issues.find((i) => i.orderItemId === orderItemId)?.id ?? null;
  return {
    packages: view,
    lines: qaFirst ? await lineRows(tx, gate, lineIssue, chip) : [],
    orderIssueIds: issues.filter((i) => !i.orderItemId && !i.packageId).map((i) => i.id),
    purchase: purchaseState(packages),
    // Buying the labels is Complete QA's own job, so a missing label isn't something to fix first.
    // Freight buys none: its gate asks for verified items only (SPEC-zones).
    // QA before packing checks the picked lines (SPEC-zones "QA before packing").
    unmet: qaFirst
      ? evaluateGate("itemsVerified", gate)
      : gate.shippingMode === "FREIGHT"
        ? evaluateGate("verifiedNoLabels", gate)
        : await purchaseConditions(tx, orderId, now, gate),
  };
}

/** The QA screen for one order. */
export async function getQaScreen(
  db: DbTx,
  actor: Actor,
  { orderId }: { orderId: string },
  { now = new Date() }: QaOptions = {},
): Promise<QaView> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { zone: { select: { shippingMode: true, stageOrder: true } } },
  });
  if (!order) throw notFound();
  const [[detail], result] = await Promise.all([
    toOrderDetails(db, [order], { now }),
    qaResult(db, orderId, { now }),
  ]);
  if (!detail) throw notFound();
  return {
    order: detail,
    customerNote: order.customerNote,
    shippingMode: order.zone.shippingMode,
    stageOrder: order.zone.stageOrder,
    ...result,
  };
}
