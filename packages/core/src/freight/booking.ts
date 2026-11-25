import type { BookFreightInput, FreightBooking as FreightBookingDto } from "@woolrus/contracts";
import type { Db, DbTx, FreightBooking, Prisma, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, forbidden, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { hasZoneAccess } from "../zones/access";
import { bookableFreightCarrier } from "./carriers";

// Freight booking (SPEC-freight "Booking"): one per freight order, made when it first reaches
// Ready. The Scheduler books it outside Woolrus and records the carrier, cost and BOL here. Woo
// hears nothing until pickup.

export const bookingInclude = {
  carrier: { select: { id: true, name: true, archivedAt: true } },
  bookedBy: { select: { name: true } },
} satisfies Prisma.FreightBookingInclude;

type BookingRow = Prisma.FreightBookingGetPayload<{ include: typeof bookingInclude }>;

/** A `@db.Date` column holds UTC midnight; the API speaks YYYY-MM-DD. */
const toDay = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);
const fromDay = (day: string | null | undefined) => (day ? new Date(`${day}T00:00:00Z`) : null);

export function toFreightBookingDto(row: BookingRow): FreightBookingDto {
  return {
    id: row.id,
    orderId: row.orderId,
    status: row.status,
    requoteNeeded: row.requoteNeeded,
    carrier: row.carrier
      ? { id: row.carrier.id, name: row.carrier.name, archived: row.carrier.archivedAt !== null }
      : null,
    costCents: row.costCents,
    currency: row.currency,
    bolNumber: row.bolNumber,
    pickupDate: toDay(row.pickupDate),
    quoteRef: row.quoteRef,
    schedulerNotes: row.schedulerNotes,
    bookedByName: row.bookedBy?.name ?? null,
    bookedAt: row.bookedAt,
    pickedUpAt: row.pickedUpAt,
    version: row.version,
  };
}

/** What the audit row keeps of a booking: the values a Scheduler enters, and where it stands. */
function auditValues(row: FreightBooking) {
  return {
    orderId: row.orderId,
    status: row.status,
    requoteNeeded: row.requoteNeeded,
    carrierId: row.carrierId,
    costCents: row.costCents,
    currency: row.currency,
    bolNumber: row.bolNumber,
    pickupDate: toDay(row.pickupDate),
    quoteRef: row.quoteRef,
    schedulerNotes: row.schedulerNotes,
  };
}

const openStatuses = ["NEEDS_QUOTE", "BOOKED"] as const;

/**
 * Called by `transition` for every move of a freight order, on its transaction: reaching Ready
 * makes the booking if there is none yet (a cancelled one opens again), and cancelling the order
 * cancels it. A booking that exists is otherwise kept as it is: re-quote is its own rule.
 */
export async function followFreightOrder(
  tx: DbTx,
  actor: Actor,
  order: { id: string; currency: string },
  to: WorkflowStatus,
): Promise<void> {
  if (to === "READY") {
    const existing = await tx.freightBooking.findUnique({ where: { orderId: order.id } });
    if (existing && existing.status !== "CANCELLED") return;
    const booking = existing
      ? await tx.freightBooking.update({
          where: { id: existing.id },
          data: { status: "NEEDS_QUOTE", version: { increment: 1 } },
        })
      : await tx.freightBooking.create({ data: { orderId: order.id, currency: order.currency } });
    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      action: existing ? "reopen" : "create",
      ...(existing ? { before: auditValues(existing) } : {}),
      after: auditValues(booking),
    });
  } else if (to === "CANCELLED") {
    const existing = await tx.freightBooking.findUnique({ where: { orderId: order.id } });
    if (!existing || !(openStatuses as readonly string[]).includes(existing.status)) return;
    const booking = await tx.freightBooking.update({
      where: { id: existing.id },
      data: { status: "CANCELLED", version: { increment: 1 } },
    });
    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      action: "cancel",
      before: auditValues(existing),
      after: auditValues(booking),
    });
  }
}

const stale = () => new AppError("CONFLICT", "errors.freight.bookingStale");

/**
 * Books a Ready freight order, or edits its booking until pickup (`freight.book` and the order's
 * zone). Needs a carrier that can still be chosen, a cost of at least 0 and a BOL; booking clears
 * a re-quote. Audited with the values before and after.
 */
export async function bookFreight(
  db: Db,
  actor: Actor,
  input: BookFreightInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<FreightBookingDto> {
  assertCan(actor, "freight.book");
  return db.$transaction(async (tx) => {
    // The order's lock: a cancel or repack racing the booking waits, and the booking sees its result.
    const order = await lockOrder(tx, input.orderId);
    if (!(await hasZoneAccess(tx, actor, order.zoneId))) throw forbidden();
    const existing = await tx.freightBooking.findUnique({ where: { orderId: input.orderId } });
    if (!existing) throw notFound();
    if (!(openStatuses as readonly string[]).includes(existing.status)) {
      throw new AppError("CONFLICT", "errors.freight.bookingClosed");
    }
    if (order.status !== "READY") throw new AppError("CONFLICT", "errors.freight.notReady");
    if (existing.version !== input.expectedVersion) throw stale();
    // An archived carrier stays on the booking that has it, but can't be chosen anew.
    if (input.carrierId !== existing.carrierId) await bookableFreightCarrier(tx, input.carrierId);
    else if (!(await tx.freightCarrier.findUnique({ where: { id: input.carrierId } }))) {
      throw notFound();
    }

    const updated = await tx.freightBooking.updateMany({
      where: { id: existing.id, version: input.expectedVersion },
      data: {
        status: "BOOKED",
        requoteNeeded: false,
        carrierId: input.carrierId,
        costCents: input.costCents,
        bolNumber: input.bolNumber,
        pickupDate: fromDay(input.pickupDate),
        quoteRef: input.quoteRef ?? null,
        schedulerNotes: input.schedulerNotes ?? null,
        bookedById: actor.userId,
        bookedAt: now,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) throw stale();
    const booking = await tx.freightBooking.findUniqueOrThrow({
      where: { id: existing.id },
      include: bookingInclude,
    });

    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      action: existing.status === "BOOKED" ? "update" : "book",
      before: auditValues(existing),
      after: auditValues(booking),
      at: now,
    });
    // The board and its badge follow the order event stream.
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return toFreightBookingDto(booking);
  });
}
