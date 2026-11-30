import { z } from "zod";
import { base, Id, IdempotencyKey, QueryBoolean } from "./base";

/** Who approves the customer note when a freight order is picked up (`Settings.freightNoteMode`). */
export const FreightNoteMode = z.enum(["ASK", "AUTO"]);
export type FreightNoteMode = z.infer<typeof FreightNoteMode>;

/** The placeholders a carrier's note template may use (SPEC-freight "Freight carriers"). */
export const FREIGHT_NOTE_PLACEHOLDERS = [
  "customer_first_name",
  "customer_name",
  "company",
  "order_number",
  "carrier",
  "bol",
  "tracking_url",
  "pickup_date",
  "pallet_count",
  "store_name",
] as const;
export type FreightNotePlaceholder = (typeof FREIGHT_NOTE_PLACEHOLDERS)[number];

/**
 * The values a note is filled with. Dates arrive already formatted for the customer. A missing,
 * null or empty value renders as nothing.
 */
export type FreightNoteContext = Partial<
  Record<FreightNotePlaceholder, string | number | null | undefined>
>;

// A `{word}` token. Braces around anything else (spaces, punctuation) are left as typed.
const placeholderPattern = /\{([A-Za-z0-9_]+)\}/g;
const known: ReadonlySet<string> = new Set(FREIGHT_NOTE_PLACEHOLDERS);

/** The `{tokens}` in a template that aren't placeholders, in order of first use. */
export function unknownPlaceholders(template: string): string[] {
  const unknown = [...template.matchAll(placeholderPattern)]
    .map((match) => match[1] as string)
    .filter((name) => !known.has(name));
  return [...new Set(unknown)];
}

/**
 * Fills a carrier's note template. Pure: the booking, the Picked up dialog and the editor's live
 * preview all render through it. Unknown tokens are left as typed; saving refuses them.
 */
export function renderFreightNote(template: string, context: FreightNoteContext): string {
  return template.replace(placeholderPattern, (token, name: string) => {
    if (!known.has(name)) return token;
    const value = context[name as FreightNotePlaceholder];
    return value === null || value === undefined ? "" : String(value);
  });
}

/** Fills a carrier's tracking URL: `{bol}` becomes the BOL number. */
export function freightTrackingUrl(trackingUrl: string, bol: string): string {
  return trackingUrl.replaceAll("{bol}", encodeURIComponent(bol));
}

/**
 * The made-up order the template editor previews against. The carrier, tracking URL and store name
 * come from the carrier being edited and the settings.
 */
export const SAMPLE_FREIGHT_NOTE_CONTEXT = {
  customer_first_name: "Maria",
  customer_name: "Maria Lopez",
  company: "Lopez Boutique",
  order_number: "27031",
  bol: "BOL-104233",
  pallet_count: 2,
} as const satisfies FreightNoteContext;

export const FreightCarrier = z.object({
  id: Id,
  name: z.string(),
  trackingUrl: z.string().nullable(),
  astProvider: z.string().nullable(),
  noteTemplate: z.string().nullable(),
  /** Archived carriers stay on old bookings and can't be chosen for new ones. */
  archived: z.boolean(),
});
export type FreightCarrier = z.infer<typeof FreightCarrier>;

const CarrierName = z.string().trim().min(1).max(80);

/** Blank means none. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === "" ? null : value))
    .nullable();

/** An http(s) URL, where `{bol}` stands for the BOL number. */
const TrackingUrl = optionalText(500).refine(
  (value) => {
    if (value === null) return true;
    try {
      const url = new URL(value.replaceAll("{bol}", "BOL"));
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  },
  { message: "errors.freight.trackingUrlInvalid" },
);

const NoteTemplate = optionalText(5000);

export const CreateFreightCarrierInput = z.object({
  idempotencyKey: IdempotencyKey,
  name: CarrierName,
  trackingUrl: TrackingUrl.optional(),
  astProvider: optionalText(80).optional(),
  noteTemplate: NoteTemplate.optional(),
});
export type CreateFreightCarrierInput = z.infer<typeof CreateFreightCarrierInput>;

/** Partial: omitted fields are left as they are; null or blank clears an optional one. */
export const UpdateFreightCarrierInput = z.object({
  id: Id,
  name: CarrierName.optional(),
  trackingUrl: TrackingUrl.optional(),
  astProvider: optionalText(80).optional(),
  noteTemplate: NoteTemplate.optional(),
});
export type UpdateFreightCarrierInput = z.infer<typeof UpdateFreightCarrierInput>;

const tags = ["Freight"];

// Changes need freight.manage (Admin). Listing the unarchived ones also serves booking (freight.book).
export const freightCarriers = {
  list: base
    .route({ method: "GET", path: "/freight/carriers", tags, summary: "List freight carriers" })
    .input(z.object({ includeArchived: QueryBoolean.default(false) }))
    .output(z.array(FreightCarrier)),

  create: base
    .route({ method: "POST", path: "/freight/carriers", tags, summary: "Add a freight carrier" })
    .input(CreateFreightCarrierInput)
    .output(FreightCarrier),

  update: base
    .route({
      method: "PATCH",
      path: "/freight/carriers/{id}",
      tags,
      summary: "Edit a freight carrier or its note template",
    })
    .input(UpdateFreightCarrierInput)
    .output(FreightCarrier),

  archive: base
    .route({
      method: "POST",
      path: "/freight/carriers/{id}/archive",
      tags,
      summary: "Archive a freight carrier",
    })
    .input(z.object({ id: Id }))
    .output(FreightCarrier),
};

// Booking and the Freight board (SPEC-freight "Booking", "Freight board").

export const FreightBookingStatus = z.enum(["NEEDS_QUOTE", "BOOKED", "PICKED_UP", "CANCELLED"]);
export type FreightBookingStatus = z.infer<typeof FreightBookingStatus>;

/** A saved pallet as the board shows it. */
export const FreightPallet = z.object({
  id: Id,
  number: z.number().int(),
  lengthIn: z.number(),
  widthIn: z.number(),
  heightIn: z.number(),
  weightOz: z.number(),
});
export type FreightPallet = z.infer<typeof FreightPallet>;

export const FreightBooking = z.object({
  id: Id,
  orderId: Id,
  status: FreightBookingStatus,
  /** Pallets changed after booking: back to needs quote until it is booked again. */
  requoteNeeded: z.boolean(),
  carrier: z.object({ id: Id, name: z.string(), archived: z.boolean() }).nullable(),
  costCents: z.number().int().nullable(),
  currency: z.string(),
  bolNumber: z.string().nullable(),
  /** A calendar day, YYYY-MM-DD. */
  pickupDate: z.iso.date().nullable(),
  quoteRef: z.string().nullable(),
  schedulerNotes: z.string().nullable(),
  bookedByName: z.string().nullable(),
  bookedAt: z.date().nullable(),
  pickedUpAt: z.date().nullable(),
  /** The customer note draft from the carrier's template; null when the carrier has none. */
  noteDraft: z.string().nullable(),
  /** An Admin edited the draft: booking changes no longer re-render it. */
  noteDraftEdited: z.boolean(),
  /** The customer note was sent (early or at pickup), so it isn't sent again. */
  noteSent: z.boolean(),
  /** The draft was edited and the booking changed since: the template would now render differently. */
  noteChangedSinceEdit: z.boolean(),
  version: z.number().int(),
});
export type FreightBooking = z.infer<typeof FreightBooking>;

/** Whether the customer note was drafted, sent, or there is none (no template). */
export const FreightNoteStatus = z.enum(["DRAFT", "SENT", "NONE"]);
export type FreightNoteStatus = z.infer<typeof FreightNoteStatus>;

export const FreightBoardRow = z.object({
  orderId: Id,
  number: z.string(),
  customerName: z.string(),
  company: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  orderedAt: z.date(),
  pallets: z.array(FreightPallet),
  totalWeightOz: z.number(),
  /** When the invoice and every pallet's placard were last printed; null while any is waiting. */
  paperworkPrintedAt: z.date().nullable(),
  noteStatus: FreightNoteStatus,
  booking: FreightBooking,
});
export type FreightBoardRow = z.infer<typeof FreightBoardRow>;

export const FreightBoard = z.object({
  /** Ready orders with an open booking: re-quote, then needs quote, then booked; oldest first. */
  rows: z.array(FreightBoardRow),
  /** Picked up in the last 7 days, newest first. Read-only. */
  recentlyPickedUp: z.array(FreightBoardRow),
  /** `Settings.freightNoteMode`: what the Picked up dialog offers. */
  noteMode: FreightNoteMode,
});
export type FreightBoard = z.infer<typeof FreightBoard>;

/** Blank means none. */
const optionalNote = (max: number) => optionalText(max).optional();

export const BookFreightInput = z.object({
  orderId: Id,
  /** The booking's version as the form saw it. */
  expectedVersion: z.number().int().positive(),
  carrierId: Id,
  /** In the order's currency. */
  costCents: z.number().int().min(0).max(100_000_000),
  bolNumber: z.string().trim().min(1).max(80),
  pickupDate: z.iso.date().nullable().optional(),
  quoteRef: optionalNote(200),
  schedulerNotes: optionalNote(2000),
});
export type BookFreightInput = z.infer<typeof BookFreightInput>;

/** The customer note as an Admin sends it. */
export const FreightNoteText = z.string().trim().min(1).max(5000);

const BookingVersion = z.object({
  orderId: Id,
  /** The booking's version as the board or order page saw it. */
  expectedVersion: z.number().int().positive(),
});

export const MarkFreightPickedUpInput = BookingVersion.extend({
  /**
   * `ASK`: `send` with the edited `text` (the draft when omitted), or not at all. `AUTO` ignores this
   * and sends the draft. Nothing is sent without a draft, or when the note already went early.
   */
  note: z.object({ send: z.boolean(), text: FreightNoteText.optional() }),
});
export type MarkFreightPickedUpInput = z.infer<typeof MarkFreightPickedUpInput>;

export const UpdateFreightNoteDraftInput = BookingVersion.extend({ text: FreightNoteText });
export type UpdateFreightNoteDraftInput = z.infer<typeof UpdateFreightNoteDraftInput>;

export const ResetFreightNoteDraftInput = BookingVersion;
export type ResetFreightNoteDraftInput = z.infer<typeof ResetFreightNoteDraftInput>;

/** `text` is the draft as edited on the order page; omitted sends the draft as it is. */
export const SendFreightNoteEarlyInput = BookingVersion.extend({
  text: FreightNoteText.optional(),
});
export type SendFreightNoteEarlyInput = z.infer<typeof SendFreightNoteEarlyInput>;

/** An order's booking for the order page; null when it has none. */
export const OrderFreightBooking = z.object({
  booking: FreightBooking.nullable(),
  noteMode: FreightNoteMode,
});
export type OrderFreightBooking = z.infer<typeof OrderFreightBooking>;

const ZoneInput = z.object({ zoneId: Id });

// Reading the board and booking need freight.book and access to the order's zone.
export const freight = {
  board: base
    .route({ method: "GET", path: "/freight/board", tags, summary: "The Freight board of a zone" })
    .input(ZoneInput)
    .output(FreightBoard),

  counts: base
    .route({
      method: "GET",
      path: "/freight/counts",
      tags,
      summary: "How many orders on a zone's Freight board still need a quote",
    })
    .input(ZoneInput)
    .output(z.object({ needsQuote: z.number().int() })),

  book: base
    .route({
      method: "POST",
      path: "/freight/bookings/{orderId}",
      tags,
      summary: "Book freight for an order, or edit its booking",
    })
    .input(BookFreightInput)
    .output(FreightBooking),

  // freight.pickup (Admin) and the order's zone.
  markPickedUp: base
    .route({
      method: "POST",
      path: "/freight/bookings/{orderId}/picked-up",
      tags,
      summary: "Mark a booked freight order picked up: it completes and Woo is told",
    })
    .input(MarkFreightPickedUpInput)
    .output(FreightBooking),

  // freight.book or freight.pickup, and the order's zone. Schedulers see the draft read-only.
  orderBooking: base
    .route({
      method: "GET",
      path: "/freight/bookings/{orderId}",
      tags,
      summary: "An order's freight booking and customer note draft",
    })
    .input(z.object({ orderId: Id }))
    .output(OrderFreightBooking),

  // The customer note draft: freight.pickup (Admin) and the order's zone. Each is audited.
  updateNoteDraft: base
    .route({
      method: "PUT",
      path: "/freight/bookings/{orderId}/note-draft",
      tags,
      summary: "Edit the customer note draft; booking changes stop re-rendering it",
    })
    .input(UpdateFreightNoteDraftInput)
    .output(FreightBooking),

  resetNoteDraft: base
    .route({
      method: "POST",
      path: "/freight/bookings/{orderId}/note-draft/reset",
      tags,
      summary: "Render the customer note draft from the carrier's template again",
    })
    .input(ResetFreightNoteDraftInput)
    .output(FreightBooking),

  sendNoteEarly: base
    .route({
      method: "POST",
      path: "/freight/bookings/{orderId}/note/send",
      tags,
      summary: "Send the customer note to WooCommerce now, before pickup",
    })
    .input(SendFreightNoteEarlyInput)
    .output(FreightBooking),
};
