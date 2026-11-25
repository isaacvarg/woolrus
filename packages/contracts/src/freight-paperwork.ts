import { z } from "zod";
import { base, Id } from "./base";

// Pallet paperwork (SPEC-freight "Pallet paperwork"): Admin and QA print each freight order's
// invoice and pallet placards and hand them to the packer. All of it needs `freight.paperwork` and
// the order's zone.

/** Waiting: some placard or the invoice isn't printed since the pallets last changed. */
export const PaperworkTab = z.enum(["pending", "printed"]);
export type PaperworkTab = z.infer<typeof PaperworkTab>;

export const PaperworkListInput = z.object({
  zoneId: Id,
  tab: PaperworkTab.default("pending"),
});
export type PaperworkListInput = z.infer<typeof PaperworkListInput>;

/** A saved pallet, numbered 1…N among the order's live pallets (the placard's "Pallet n of N"). */
export const PaperworkPallet = z.object({
  id: Id,
  position: z.number().int(),
  lengthIn: z.number().nullable(),
  widthIn: z.number().nullable(),
  heightIn: z.number().nullable(),
  weightOz: z.number().nullable(),
  placardPrintedAt: z.date().nullable(),
});
export type PaperworkPallet = z.infer<typeof PaperworkPallet>;

export const PaperworkRow = z.object({
  orderId: Id,
  number: z.string(),
  customerName: z.string(),
  company: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  pallets: z.array(PaperworkPallet),
  invoicePrintedAt: z.date().nullable(),
  /** The last print of any of the order's paperwork, and who did it. */
  lastPrintedAt: z.date().nullable(),
  printedBy: z.string().nullable(),
});
export type PaperworkRow = z.infer<typeof PaperworkRow>;

export const PaperworkList = z.object({
  /** `Settings.freightPrintTogether`: one Print paperwork button, or Print placards and Print invoice. */
  printTogether: z.boolean(),
  rows: z.array(PaperworkRow),
});
export type PaperworkList = z.infer<typeof PaperworkList>;

/**
 * What was just printed. `placards` lists the pallets the print page showed: they must still be
 * the order's live pallets, or the "n of N" on the paper is out of date (`errors.freight.palletsChanged`).
 */
export const MarkPaperworkPrintedInput = z
  .object({
    orderId: Id,
    placards: z.array(Id).max(100).optional(),
    invoice: z.boolean().default(false),
  })
  .refine((input) => input.invoice || (input.placards?.length ?? 0) > 0, {
    message: "errors.validation",
  });
export type MarkPaperworkPrintedInput = z.input<typeof MarkPaperworkPrintedInput>;

/** The placard print page's data: one landscape page per pallet. */
export const Placards = z.object({
  orderId: Id,
  number: z.string(),
  customerName: z.string(),
  company: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  pallets: z.array(PaperworkPallet),
  /** The order page's URL as a QR code, rendered on the server. */
  qrSvg: z.string(),
});
export type Placards = z.infer<typeof Placards>;

const tags = ["Freight"];

export const freightPaperwork = {
  list: base
    .route({
      method: "GET",
      path: "/freight/paperwork",
      tags,
      summary: "Freight orders whose pallet paperwork is waiting to print, or was printed",
    })
    .input(PaperworkListInput)
    .output(PaperworkList),

  placards: base
    .route({
      method: "GET",
      path: "/freight/paperwork/{orderId}/placards",
      tags,
      summary: "An order's pallet placards, for the print page",
    })
    .input(z.object({ orderId: Id }))
    .output(Placards),

  markPrinted: base
    .route({
      method: "POST",
      path: "/freight/paperwork/{orderId}/printed",
      tags,
      summary: "Record that an order's placards or invoice were printed",
    })
    .input(MarkPaperworkPrintedInput)
    .output(z.object({ printedAt: z.date() })),
};
