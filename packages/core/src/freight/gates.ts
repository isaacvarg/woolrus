import type { DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import type { UnmetCondition } from "../errors";
import type { Actor } from "../permissions";

// The checks `workflow` and `zones` ask of freight, read in the caller's transaction. This module
// imports no workflow, zones or packing code, so they call it directly: there is nothing to
// register, and no code path can skip a check by not importing freight.

/**
 * SPEC-freight "Require placards": with `Settings.freightRequirePlacards` on, one
 * `errors.freight.placardsMissing` per live pallet whose placard isn't printed and applied.
 */
export async function placardsUnmet(tx: DbTx, orderId: string): Promise<UnmetCondition[]> {
  const settings = await tx.settings.findFirst({ select: { freightRequirePlacards: true } });
  if (!settings?.freightRequirePlacards) return [];
  const waiting = await tx.package.findMany({
    where: {
      orderId,
      kind: "PALLET",
      discardedAt: null,
      OR: [{ placardPrintedAt: null }, { placardAppliedAt: null }],
    },
    orderBy: { number: "asc" },
    select: { number: true },
  });
  return waiting.map((p) => ({
    messageKey: "errors.freight.placardsMissing",
    params: { package: p.number },
  }));
}

/** SPEC-freight "Booking": a booked order can't change zone. */
export async function isFreightBooked(tx: DbTx, orderId: string): Promise<boolean> {
  const booking = await tx.freightBooking.findUnique({
    where: { orderId },
    select: { status: true },
  });
  return booking?.status === "BOOKED";
}

/**
 * Cancels the order's open (needs quote or booked) booking, audited on the order: the order was
 * cancelled, left freight, or was completed some way other than pickup.
 */
export async function cancelOpenBooking(tx: DbTx, actor: Actor, orderId: string): Promise<void> {
  const existing = await tx.freightBooking.findUnique({ where: { orderId } });
  if (existing?.status !== "NEEDS_QUOTE" && existing?.status !== "BOOKED") return;
  const booking = await tx.freightBooking.update({
    where: { id: existing.id },
    data: { status: "CANCELLED", version: { increment: 1 } },
  });
  await recordAudit(tx, actor, {
    entityType: "FreightBooking",
    entityId: booking.id,
    orderId,
    action: "cancel",
    before: bookingAuditValues(existing),
    after: bookingAuditValues(booking),
  });
}

/** What a booking's audit row keeps: the values a Scheduler enters, and where it stands. */
export function bookingAuditValues(row: {
  orderId: string;
  status: string;
  requoteNeeded: boolean;
  carrierId: string | null;
  costCents: number | null;
  currency: string;
  bolNumber: string | null;
  pickupDate: Date | null;
  quoteRef: string | null;
  schedulerNotes: string | null;
}) {
  return {
    orderId: row.orderId,
    status: row.status,
    requoteNeeded: row.requoteNeeded,
    carrierId: row.carrierId,
    costCents: row.costCents,
    currency: row.currency,
    bolNumber: row.bolNumber,
    pickupDate: row.pickupDate ? row.pickupDate.toISOString().slice(0, 10) : null,
    quoteRef: row.quoteRef,
    schedulerNotes: row.schedulerNotes,
  };
}
