import type { FreightBoard, FreightBoardRow, FreightNoteStatus } from "@woolrus/contracts";
import type { DbTx, Prisma } from "@woolrus/db";
import { forbidden } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { toNumber } from "../units";
import { hasZoneAccess } from "../zones/access";
import { bookingInclude, toFreightBookingDto } from "./booking";
import { noteChangedSinceEdit } from "./note";
import { paperworkPrintedAt } from "./paperwork";

// The Freight board (SPEC-freight "Freight board"): a freight zone's orders whose packing is done
// (Ready) and whose booking is still open, for the Scheduler. Orders still in QA or Packing aren't
// there yet. Picked-up ones stay visible, read-only, for a week.

const RECENT_DAYS = 7;

const rowInclude = {
  packages: {
    where: { kind: "PALLET", discardedAt: null },
    orderBy: { number: "asc" },
    select: {
      id: true,
      number: true,
      lengthIn: true,
      widthIn: true,
      heightIn: true,
      weightOz: true,
      placardPrintedAt: true,
    },
  },
  freightBooking: { include: bookingInclude },
  freightPaperwork: { select: { invoicePrintedAt: true } },
} satisfies Prisma.OrderInclude;

type BoardOrder = Prisma.OrderGetPayload<{ include: typeof rowInclude }>;

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

function noteStatus(booking: {
  noteId: string | null;
  noteDraft: string | null;
}): FreightNoteStatus {
  if (booking.noteId) return "SENT";
  return booking.noteDraft ? "DRAFT" : "NONE";
}

function toRow(order: BoardOrder, changedSinceEdit = false): FreightBoardRow {
  const booking = order.freightBooking;
  if (!booking) throw new Error(`freight board: order ${order.id} has no booking`);
  const address = (order.shippingAddress ?? {}) as Record<string, unknown>;
  // A pallet always has its dimensions and weight (packages_pallet_shape_check).
  const pallets = order.packages.map((p) => ({
    id: p.id,
    number: p.number,
    lengthIn: toNumber(p.lengthIn) ?? 0,
    widthIn: toNumber(p.widthIn) ?? 0,
    heightIn: toNumber(p.heightIn) ?? 0,
    weightOz: toNumber(p.weightOz) ?? 0,
  }));
  return {
    orderId: order.id,
    number: order.number,
    customerName: order.customerName,
    company: text(address.company),
    city: text(address.city),
    state: text(address.state),
    orderedAt: order.orderedAt,
    pallets,
    totalWeightOz: pallets.reduce((sum, p) => sum + p.weightOz, 0),
    paperworkPrintedAt: paperworkPrintedAt(
      order.packages,
      order.freightPaperwork?.invoicePrintedAt,
    ),
    noteStatus: noteStatus(booking),
    booking: toFreightBookingDto(booking, { noteChangedSinceEdit: changedSinceEdit }),
  };
}

/** Re-quote first, then needs quote, then booked. */
function rank(row: FreightBoardRow): number {
  if (row.booking.requoteNeeded) return 0;
  return row.booking.status === "NEEDS_QUOTE" ? 1 : 2;
}

async function assertBoardAccess(tx: DbTx, actor: Actor, zoneId: string) {
  assertCan(actor, "freight.book");
  if (!(await hasZoneAccess(tx, actor, zoneId))) throw forbidden();
}

export async function freightBoard(
  db: DbTx,
  actor: Actor,
  { zoneId }: { zoneId: string },
  { now = new Date() }: { now?: Date } = {},
): Promise<FreightBoard> {
  await assertBoardAccess(db, actor, zoneId);
  const open = await db.order.findMany({
    where: {
      zoneId,
      status: "READY",
      freightBooking: { status: { in: ["NEEDS_QUOTE", "BOOKED"] } },
    },
    include: rowInclude,
    orderBy: [{ orderedAt: "asc" }, { id: "asc" }],
  });
  const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000);
  const pickedUp = await db.order.findMany({
    where: { zoneId, freightBooking: { status: "PICKED_UP", pickedUpAt: { gte: since } } },
    include: rowInclude,
    orderBy: [{ freightBooking: { pickedUpAt: "desc" } }, { id: "asc" }],
  });
  // `sort` is stable, so the oldest-first order holds within each group.
  // The edit warning needs a render; only edited, unsent drafts (rare) pay for it.
  const rows: FreightBoardRow[] = [];
  for (const order of open) {
    const booking = order.freightBooking;
    rows.push(toRow(order, booking ? await noteChangedSinceEdit(db, booking) : false));
  }
  rows.sort((a, b) => rank(a) - rank(b));
  const { freightNoteMode } = await loadSettings(db);
  return {
    rows,
    recentlyPickedUp: pickedUp.map((order) => toRow(order)),
    noteMode: freightNoteMode,
  };
}

/** The nav badge: board rows still waiting for a quote, re-quotes included. */
export async function freightCounts(
  db: DbTx,
  actor: Actor,
  { zoneId }: { zoneId: string },
): Promise<{ needsQuote: number }> {
  await assertBoardAccess(db, actor, zoneId);
  const needsQuote = await db.order.count({
    where: { zoneId, status: "READY", freightBooking: { status: "NEEDS_QUOTE" } },
  });
  return { needsQuote };
}
