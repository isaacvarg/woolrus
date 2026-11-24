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
