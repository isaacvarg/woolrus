import {
  type FreightBooking as FreightBookingDto,
  type FreightNoteContext,
  freightTrackingUrl,
  type OrderFreightBooking,
  type ResetFreightNoteDraftInput,
  renderFreightNote,
  type SendFreightNoteEarlyInput,
  type UpdateFreightNoteDraftInput,
} from "@woolrus/contracts";
import type { Db, DbTx, FreightBooking, WorkflowStatus } from "@woolrus/db";
import { recordAudit } from "../audit";
import { enqueue } from "../enqueue";
import { AppError, forbidden, notFound } from "../errors";
import { queues } from "../jobs";
import { type Actor, assertCan, can } from "../permissions";
import { loadSettings } from "../settings/service";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { hasZoneAccess } from "../zones/access";
import { bookingInclude, toFreightBookingDto } from "./booking";
import { storeNameOf } from "./invoice";

// The customer note draft (SPEC-freight "The customer note draft"): rendered from the carrier's
// template when the order is booked, and again when the booking changes, until an Admin edits it.
// It is sent once, as a CUSTOMER `Note`: early from the order page, or at pickup.

/** A `@db.Date` pickup day as the customer reads it ("Dec 2, 2026"). */
const pickupDay = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

/** The carrier's template filled for the order as it stands; null when there's nothing to render. */
export async function renderNoteFor(tx: DbTx, orderId: string): Promise<string | null> {
  const booking = await tx.freightBooking.findUnique({
    where: { orderId },
    include: {
      carrier: { select: { name: true, trackingUrl: true, noteTemplate: true } },
      order: { select: { number: true, customerName: true, shippingAddress: true } },
    },
  });
  const template = booking?.carrier?.noteTemplate;
  if (!booking?.carrier || !template) return null;
  const pallets = await tx.package.count({
    where: { orderId, kind: "PALLET", discardedAt: null },
  });
  const settings = await loadSettings(tx);
  const address = (booking.order.shippingAddress ?? {}) as { company?: unknown };
  const { carrier, bolNumber } = booking;
  const context: FreightNoteContext = {
    customer_first_name: booking.order.customerName.trim().split(/\s+/)[0],
    customer_name: booking.order.customerName,
    company: typeof address.company === "string" ? address.company : null,
    order_number: booking.order.number,
    carrier: carrier.name,
    bol: bolNumber,
    tracking_url:
      carrier.trackingUrl && bolNumber ? freightTrackingUrl(carrier.trackingUrl, bolNumber) : null,
    pickup_date: booking.pickupDate ? pickupDay.format(booking.pickupDate) : null,
    pallet_count: pallets,
    store_name: storeNameOf(settings.shipFromAddress),
  };
  return renderFreightNote(template, context);
}

/**
 * Re-renders the draft after a booking change, on the caller's transaction, unless an Admin edited
 * it or it was sent. Bumps nothing: the caller's write already moved the booking's version.
 */
export async function refreshNoteDraft(tx: DbTx, orderId: string): Promise<void> {
  const booking = await tx.freightBooking.findUnique({ where: { orderId } });
  if (!booking || booking.noteDraftEdited || booking.noteId) return;
  const draft = await renderNoteFor(tx, orderId);
  if (draft === booking.noteDraft) return;
  await tx.freightBooking.update({ where: { id: booking.id }, data: { noteDraft: draft } });
}

const EDIT_ACTION = "noteDraft.update";

/**
 * An edited draft whose booking changed since the edit: the template now renders differently from
 * what it rendered when the Admin edited it (kept on the edit's audit row as `basis`).
 */
export async function noteChangedSinceEdit(tx: DbTx, booking: FreightBooking): Promise<boolean> {
  if (!booking.noteDraftEdited || booking.noteId) return false;
  const edit = await tx.auditEvent.findFirst({
    where: { entityType: "FreightBooking", entityId: booking.id, action: EDIT_ACTION },
    orderBy: [{ at: "desc" }, { id: "desc" }],
    select: { after: true },
  });
  const basis = (edit?.after as { basis?: string | null } | null)?.basis ?? null;
  return basis !== (await renderNoteFor(tx, booking.orderId));
}

/** The booking as the API shows it, with the edit warning worked out. */
export async function bookingDto(tx: DbTx, bookingId: string): Promise<FreightBookingDto> {
  const row = await tx.freightBooking.findUniqueOrThrow({
    where: { id: bookingId },
    include: bookingInclude,
  });
  return toFreightBookingDto(row, { noteChangedSinceEdit: await noteChangedSinceEdit(tx, row) });
}

const stale = () => new AppError("CONFLICT", "errors.freight.bookingStale");
const alreadySent = () => new AppError("CONFLICT", "errors.freight.noteAlreadySent");

/**
 * The booking to change the note of, under the order's lock: `freight.pickup`, the order's zone,
 * an open booking at the version the page saw, and a note not yet sent.
 */
async function noteBooking(
  tx: DbTx,
  actor: Actor,
  input: { orderId: string; expectedVersion: number },
): Promise<{ booking: FreightBooking; order: { id: string; status: WorkflowStatus } }> {
  const order = await lockOrder(tx, input.orderId);
  if (!(await hasZoneAccess(tx, actor, order.zoneId))) throw forbidden();
  const booking = await tx.freightBooking.findUnique({ where: { orderId: order.id } });
  if (!booking) throw notFound();
  if (booking.status === "PICKED_UP" || booking.status === "CANCELLED") {
    throw new AppError("CONFLICT", "errors.freight.bookingClosed");
  }
  if (booking.version !== input.expectedVersion) throw stale();
  if (booking.noteId) throw alreadySent();
  return { booking, order };
}

/** Edits the draft: from now on booking changes leave it alone. Audited, with what the template rendered then. */
export async function updateNoteDraft(
  db: Db,
  actor: Actor,
  input: UpdateFreightNoteDraftInput,
): Promise<FreightBookingDto> {
  assertCan(actor, "freight.pickup");
  return db.$transaction(async (tx) => {
    const { booking: existing, order } = await noteBooking(tx, actor, input);
    const booking = await tx.freightBooking.update({
      where: { id: existing.id },
      data: { noteDraft: input.text, noteDraftEdited: true, version: { increment: 1 } },
    });
    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      action: EDIT_ACTION,
      orderId: booking.orderId,
      before: { noteDraft: existing.noteDraft, noteDraftEdited: existing.noteDraftEdited },
      after: {
        noteDraft: booking.noteDraft,
        noteDraftEdited: true,
        basis: await renderNoteFor(tx, booking.orderId),
      },
    });
    await notifyOrderChanged(tx, order);
    return bookingDto(tx, booking.id);
  });
}

/** Renders the draft from the carrier's template again and lets booking changes follow it. Audited. */
export async function resetNoteDraft(
  db: Db,
  actor: Actor,
  input: ResetFreightNoteDraftInput,
): Promise<FreightBookingDto> {
  assertCan(actor, "freight.pickup");
  return db.$transaction(async (tx) => {
    const { booking: existing, order } = await noteBooking(tx, actor, input);
    const booking = await tx.freightBooking.update({
      where: { id: existing.id },
      data: {
        noteDraft: await renderNoteFor(tx, existing.orderId),
        noteDraftEdited: false,
        version: { increment: 1 },
      },
    });
    await recordAudit(tx, actor, {
      entityType: "FreightBooking",
      entityId: booking.id,
      action: "noteDraft.reset",
      orderId: booking.orderId,
      before: { noteDraft: existing.noteDraft, noteDraftEdited: existing.noteDraftEdited },
      after: { noteDraft: booking.noteDraft, noteDraftEdited: false },
    });
    await notifyOrderChanged(tx, order);
    return bookingDto(tx, booking.id);
  });
}

/**
 * Sends `text` as the booking's CUSTOMER note, on the caller's transaction: the `Note` (audited as
 * any note is), the booking's `noteId` and draft, and the send on the booking's audit. The caller
 * has checked the note wasn't sent and holds the order's lock.
 */
export async function createCustomerNote(
  tx: DbTx,
  actor: Actor,
  booking: FreightBooking,
  text: string,
  { at, now }: { at: "early" | "pickup"; now?: Date },
): Promise<string> {
  const note = await tx.note.create({
    data: {
      orderId: booking.orderId,
      authorId: actor.userId,
      content: text,
      visibility: "CUSTOMER",
    },
  });
  await recordAudit(tx, actor, {
    entityType: "Note",
    entityId: note.id,
    orderId: note.orderId,
    action: "create",
    after: { orderId: note.orderId, content: note.content, visibility: note.visibility },
    ...(now ? { at: now } : {}),
  });
  const edited = booking.noteDraftEdited || text !== booking.noteDraft;
  await tx.freightBooking.update({
    where: { id: booking.id },
    data: { noteId: note.id, noteDraft: text, noteDraftEdited: edited },
  });
  await recordAudit(tx, actor, {
    entityType: "FreightBooking",
    entityId: booking.id,
    action: "note.send",
    orderId: booking.orderId,
    after: { noteId: note.id, at, edited },
    ...(now ? { at: now } : {}),
  });
  return note.id;
}

/**
 * **Send early** from the order page: the customer note now, pushed to WooCommerce right away by
 * the `woo.pushNotes` job. Pickup then sends nothing more.
 */
export async function sendNoteEarly(
  db: Db,
  actor: Actor,
  input: SendFreightNoteEarlyInput,
): Promise<FreightBookingDto> {
  assertCan(actor, "freight.pickup");
  return db.$transaction(async (tx) => {
    const { booking: existing, order } = await noteBooking(tx, actor, input);
    if (existing.noteDraft === null) {
      throw new AppError("CONFLICT", "errors.freight.noNoteDraft");
    }
    const text = input.text ?? existing.noteDraft;
    const noteId = await createCustomerNote(tx, actor, existing, text, { at: "early" });
    await tx.freightBooking.update({
      where: { id: existing.id },
      data: { version: { increment: 1 } },
    });
    await enqueue(tx, queues.wooPushNotes, { orderId: existing.orderId, noteId });
    await notifyOrderChanged(tx, order);
    return bookingDto(tx, existing.id);
  });
}

/** An order's booking for the order page: `freight.book` or `freight.pickup`, and its zone. */
export async function orderFreightBooking(
  db: DbTx,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<OrderFreightBooking> {
  if (!can(actor, "freight.book") && !can(actor, "freight.pickup")) throw forbidden();
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { zoneId: true, freightBooking: { select: { id: true } } },
  });
  if (!order) throw notFound();
  if (!(await hasZoneAccess(db, actor, order.zoneId))) throw forbidden();
  const { freightNoteMode } = await loadSettings(db);
  return {
    booking: order.freightBooking ? await bookingDto(db, order.freightBooking.id) : null,
    noteMode: freightNoteMode,
  };
}
