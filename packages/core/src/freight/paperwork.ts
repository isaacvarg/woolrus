import type {
  MarkPaperworkPrintedInput,
  PaperworkList,
  PaperworkListInput,
  PaperworkPallet,
  PaperworkRow,
  Placards,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { toNumber } from "../units";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { assertZoneAccess } from "../zones/access";

// Pallet paperwork (SPEC-freight "Pallet paperwork"): Admin and QA print each freight order's
// invoice and one placard per pallet, then hand them to the packer. An order is waiting while any
// live pallet's placard or its invoice isn't printed. A pallet change clears placards (see
// `palletsChanged`), which brings the order back.

/** Orders past these have no paperwork to print. */
const closedStatuses = ["COMPLETED", "CANCELLED"] as const;

const livePallet = {
  kind: "PALLET",
  discardedAt: null,
} as const satisfies Prisma.PackageWhereInput;

/** Some placard or the invoice is still to print. */
const waiting: Prisma.OrderWhereInput = {
  OR: [
    { packages: { some: { ...livePallet, placardPrintedAt: null } } },
    { freightPaperwork: { is: null } },
    { freightPaperwork: { is: { invoicePrintedAt: null } } },
  ],
};

/**
 * When the order's paperwork was all printed: the latest of the invoice and every live pallet's
 * placard, or null while any of them is waiting (the list's `waiting`, for one order).
 */
export function paperworkPrintedAt(
  pallets: readonly { placardPrintedAt: Date | null }[],
  invoicePrintedAt: Date | null | undefined,
): Date | null {
  const times = [invoicePrintedAt ?? null, ...pallets.map((p) => p.placardPrintedAt)];
  if (pallets.length === 0 || times.some((t) => t === null)) return null;
  return new Date(Math.max(...times.map((t) => (t as Date).getTime())));
}

const orderInclude = {
  packages: { where: livePallet, orderBy: { number: "asc" } },
  freightPaperwork: { include: { printedBy: { select: { name: true } } } },
} as const satisfies Prisma.OrderInclude;

type PaperworkOrder = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

/** The ship-to fields a placard and the list show, from the stored address. */
function shipToOf(json: Prisma.JsonValue) {
  const address = json && typeof json === "object" && !Array.isArray(json) ? json : {};
  const field = (name: string) => {
    const value = address[name];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  return { company: field("company"), city: field("city"), state: field("state") };
}

function palletsOf(order: PaperworkOrder): PaperworkPallet[] {
  return order.packages.map((p, index) => ({
    id: p.id,
    position: index + 1,
    lengthIn: toNumber(p.lengthIn),
    widthIn: toNumber(p.widthIn),
    heightIn: toNumber(p.heightIn),
    weightOz: toNumber(p.weightOz),
    placardPrintedAt: p.placardPrintedAt,
  }));
}

function toRow(order: PaperworkOrder): PaperworkRow {
  const paperwork = order.freightPaperwork;
  return {
    orderId: order.id,
    number: order.number,
    customerName: order.customerName,
    ...shipToOf(order.shippingAddress),
    pallets: palletsOf(order),
    invoicePrintedAt: paperwork?.invoicePrintedAt ?? null,
    lastPrintedAt: paperwork?.updatedAt ?? null,
    printedBy: paperwork?.printedBy?.name ?? null,
  };
}

const PRINTED_LIMIT = 50;

/**
 * The zone's Pallet paperwork list (`freight.paperwork` and the zone): freight orders with at least
 * one saved pallet. Waiting ones oldest first; Printed ones (for reprints) last printed first.
 */
export async function listPaperwork(
  db: DbTx,
  actor: Actor,
  { zoneId, tab = "pending" }: PaperworkListInput,
): Promise<PaperworkList> {
  assertCan(actor, "freight.paperwork");
  const zone = await assertZoneAccess(db, actor, zoneId);
  const settings = await loadSettings(db);
  if (zone.shippingMode !== "FREIGHT")
    return { printTogether: settings.freightPrintTogether, rows: [] };
  const where: Prisma.OrderWhereInput = {
    zoneId,
    status: { notIn: [...closedStatuses] },
    packages: { some: livePallet },
    ...(tab === "pending" ? waiting : { NOT: waiting }),
  };
  const orders = await db.order.findMany({
    where,
    include: orderInclude,
    orderBy:
      tab === "pending"
        ? [{ orderedAt: "asc" }, { id: "asc" }]
        : [{ freightPaperwork: { updatedAt: "desc" } }, { id: "asc" }],
    ...(tab === "printed" ? { take: PRINTED_LIMIT } : {}),
  });
  return { printTogether: settings.freightPrintTogether, rows: orders.map(toRow) };
}

/** The order, if the actor may print its paperwork: a freight-zone order in a zone they work in. */
async function paperworkOrder(db: DbTx, actor: Actor, orderId: string) {
  assertCan(actor, "freight.paperwork");
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { ...orderInclude, zone: { select: { shippingMode: true } } },
  });
  if (!order) throw notFound();
  await assertZoneAccess(db, actor, order.zoneId);
  if (order.zone.shippingMode !== "FREIGHT")
    throw new AppError("CONFLICT", "errors.freight.notFreight");
  return order;
}

/** The placard print page's data, without the QR (the server renders it from the order URL). */
export async function getPlacards(
  db: DbTx,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<Omit<Placards, "qrSvg">> {
  const order = await paperworkOrder(db, actor, orderId);
  return {
    orderId: order.id,
    number: order.number,
    customerName: order.customerName,
    ...shipToOf(order.shippingAddress),
    pallets: palletsOf(order),
  };
}

/**
 * Records a print: the placards of the pallets the page showed, and/or the invoice. Placards are
 * refused when the pallets changed since the page loaded, because the paper's "n of N" is then
 * wrong. Printing again just stamps again.
 */
export async function markPaperworkPrinted(
  db: Db,
  actor: Actor,
  { orderId, placards, invoice = false }: MarkPaperworkPrintedInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<{ printedAt: Date }> {
  const printing = placards ?? [];
  if (printing.length === 0 && !invoice) {
    throw new AppError("BAD_REQUEST", "errors.validation");
  }
  return db.$transaction(async (tx) => {
    assertCan(actor, "freight.paperwork");
    // Packing locks the order around a pallet change, so the pallets read next stay as they are.
    await lockOrder(tx, orderId);
    const order = await paperworkOrder(tx, actor, orderId);
    if (printing.length > 0) {
      const live = new Set(order.packages.map((p) => p.id));
      const same = printing.length === live.size && printing.every((id) => live.has(id));
      if (!same) throw new AppError("CONFLICT", "errors.freight.palletsChanged");
      await tx.package.updateMany({
        where: { id: { in: printing }, ...livePallet },
        data: { placardPrintedAt: now },
      });
    }
    const printedById = actor.userId;
    await tx.freightPaperwork.upsert({
      where: { orderId },
      create: { orderId, printedById, invoicePrintedAt: invoice ? now : null, updatedAt: now },
      update: { printedById, ...(invoice ? { invoicePrintedAt: now } : {}), updatedAt: now },
    });
    await recordAudit(tx, actor, {
      entityType: "FreightPaperwork",
      entityId: orderId,
      orderId,
      action: "freightPaperwork.print",
      after: { placards: printing, invoice },
      at: now,
    });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return { printedAt: now };
  });
}

/**
 * The order's pallets changed (SPEC-freight: "a pallet change clears its placardPrintedAt"). Adding
 * or removing a pallet changes every placard's "of N", so it clears them all; a new size or weight
 * clears that pallet's. The Applied tick goes with the print: that paper is now wrong. Packing calls
 * it inside its transaction.
 */
export async function palletsChanged(
  tx: DbTx,
  { orderId, packageId }: { orderId: string; packageId?: string },
): Promise<void> {
  await tx.package.updateMany({
    where: {
      orderId,
      ...(packageId ? { id: packageId } : {}),
      OR: [{ placardPrintedAt: { not: null } }, { placardAppliedAt: { not: null } }],
    },
    data: { placardPrintedAt: null, placardAppliedAt: null, placardAppliedById: null },
  });
}
