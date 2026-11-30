import type {
  FreightBooking as FreightBookingDto,
  MarkFreightPickedUpInput,
} from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { enqueue } from "../enqueue";
import { AppError, forbidden, notFound } from "../errors";
import { queues } from "../jobs";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { lockOrder } from "../workflow/lock";
import { transition } from "../workflow/service";
import { hasZoneAccess } from "../zones/access";
import { bookingDto, createCustomerNote } from "./note";

// Picked up (SPEC-freight "Picked up"): the carrier collected the pallets. The order becomes
// Completed and only now is WooCommerce told, through the same woo.push job parcels use.

/**
 * Runs the `pickedUp` transition (`freight.pickup`, the order's zone, the `freightBooked` gate),
 * marks the booking `PICKED_UP`, sends the customer note and queues `woo.push`, all in one
 * transaction. `expectedVersion` is the booking's, as the board showed it.
 *
 * The note (`Settings.freightNoteMode`): `ASK` sends `note.text` (the draft when omitted) when
 * `note.send`, `AUTO` always sends the draft. There's none without a draft, or once sent early.
 */
export async function markPickedUp(
  db: Db,
  actor: Actor,
  input: MarkFreightPickedUpInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<FreightBookingDto> {
  // Permission first, as in `transition`: a Scheduler learns nothing about the order.
  assertCan(actor, "freight.pickup");
  return db.$transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId);
    if (!(await hasZoneAccess(tx, actor, order.zoneId))) throw forbidden();
    const existing = await tx.freightBooking.findUnique({ where: { orderId: order.id } });
    if (!existing) throw notFound();
    if (existing.status === "PICKED_UP" || existing.status === "CANCELLED") {
      throw new AppError("CONFLICT", "errors.freight.bookingClosed");
    }
    if (existing.version !== input.expectedVersion) {
      throw new AppError("CONFLICT", "errors.freight.bookingStale");
    }

    // The gate reads the booking under the order's lock, so a re-quote can't slip in between.
    await transition(
      tx,
      actor,
      { orderId: order.id, expectedVersion: order.version, to: "COMPLETED", kind: "pickedUp" },
      { now },
    );
    const booking = await tx.freightBooking.update({
      where: { id: existing.id },
      data: {
        status: "PICKED_UP",
        pickedUpById: actor.userId,
        pickedUpAt: now,
        version: { increment: 1 },
      },
    });
    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      orderId: order.id,
      action: "pickUp",
      before: { orderId: order.id, status: existing.status },
      after: { orderId: order.id, status: booking.status },
      at: now,
    });

    if (booking.noteDraft !== null && booking.noteId === null) {
      const { freightNoteMode } = await loadSettings(tx);
      const text =
        freightNoteMode === "AUTO"
          ? booking.noteDraft
          : input.note.send
            ? (input.note.text ?? booking.noteDraft)
            : null;
      if (text !== null) {
        await createCustomerNote(tx, actor, booking, text, { at: "pickup", now });
      } else {
        await recordAudit(tx, actor, {
          entityType: "FreightBooking",
          entityId: booking.id,
          action: "note.skip",
          orderId: order.id,
          after: { noteDraft: booking.noteDraft },
          at: now,
        });
      }
    }

    // As `shipOrders` does for parcels: the job commits (or rolls back) with the status change.
    await tx.order.update({
      where: { id: order.id },
      data: { wooPushStatus: "PENDING", wooPushAttempts: 0, wooPushError: null },
    });
    await enqueue(tx, queues.wooPush, { orderId: order.id }, { singletonKey: order.id });
    return bookingDto(tx, booking.id);
  });
}
