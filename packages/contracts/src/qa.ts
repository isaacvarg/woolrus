import { z } from "zod";
import { base, Id, IdempotencyKey } from "./base";
import { RateSelectionReason } from "./carriers";
import { LotDto } from "./lumexia";
import { LineAttribute, OrderDetail } from "./orders";
import { Trip } from "./pack-checks";
import { PackageKind } from "./packing";
import { ShippingMode, StageOrder } from "./zones";

// QA (SPEC-qa "API"). Writes need the order in QA and the caller's live claim.

const tags = ["QA"];

export const LabelState = z.enum([
  "PURCHASING",
  "ACTIVE",
  "PURCHASE_FAILED",
  "VOID_REQUESTED",
  "VOIDED",
  "VOID_REJECTED",
  "WRITTEN_OFF",
]);
export type LabelState = z.infer<typeof LabelState>;

/** A package's label as QA sees it: state, what was bought and what went wrong (a message key). */
export const QaLabel = z.object({
  id: Id,
  status: LabelState,
  trackingNumber: z.string().nullable(),
  carrierCode: z.string(),
  serviceCode: z.string(),
  costCents: z.number().int().nullable(),
  quotedAmountCents: z.number().int().nullable(),
  /** A message key (`errors.*`), never literal text. */
  error: z.string().nullable(),
  purchasedBy: z.string().nullable(),
  purchasedAt: z.date().nullable(),
});
export type QaLabel = z.infer<typeof QaLabel>;

/** One package row: a line's units in this package, and how many QA has confirmed. */
export const QaRow = z.object({
  id: Id,
  orderItemId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  imageUrl: z.string().nullable(),
  attributes: z.array(LineAttribute),
  quantity: z.number().int(),
  verifiedQuantity: z.number().int(),
  verifiedBy: z.string().nullable(),
  verifiedAt: z.date().nullable(),
  /** Who picked the line and who packed this row, for the order drawer. */
  pickedBy: z.string().nullable(),
  packedBy: z.string().nullable(),
  /** The open Critical issue that names this row's line or package; null when none does. */
  criticalIssueId: Id.nullable(),
  /** The line's product needs a Lumexia lot (SPEC-lumexia). */
  needsLot: z.boolean(),
  /** The row's lots, the default first; a `WRONG_ITEM` one blocks the label. */
  lots: z.array(LotDto),
  /** In a combined order, the number of the order the line is on (its chip); null for an order alone. */
  orderNumber: z.string().nullable(),
});
export type QaRow = z.infer<typeof QaRow>;

/** A short note, only with reason OTHER. */
export const RateSelectionNote = z.string().trim().min(1).max(200);

export const QaRate = z.object({
  id: Id,
  carrierCode: z.string(),
  serviceName: z.string(),
  amountCents: z.number().int(),
  deliveryDays: z.number().int().nullable(),
  selected: z.boolean(),
  expired: z.boolean(),
  /** The provider can quote this rate but not buy it, so it can't be selected. */
  quoteOnly: z.boolean(),
  /** The package's cheapest rate that can be bought, by carriers' tie rule. */
  cheapest: z.boolean(),
});
export type QaRate = z.infer<typeof QaRate>;

const Size = z.object({ lengthIn: z.number(), widthIn: z.number(), heightIn: z.number() });

/**
 * A packing check trip saved when the order left Packing (SPEC-packing A1 "QA side"), with how it
 * got through: an approval, or an Admin's force-status. A packer's overweight reason is in the
 * `OVER_MAX` trip's details.
 */
export const QaTrip = z.object({
  id: Id,
  trip: Trip,
  approval: z.object({ approver: z.string(), reason: z.string(), at: z.date() }).nullable(),
  forced: z.object({ by: z.string().nullable(), reason: z.string(), at: z.date() }).nullable(),
  acknowledgedBy: z.string().nullable(),
  acknowledgedAt: z.date().nullable(),
});
export type QaTrip = z.infer<typeof QaTrip>;

export const QaPackage = z.object({
  id: Id,
  number: z.number().int(),
  kind: PackageKind,
  boxName: z.string().nullable(),
  weightOz: z.number().nullable(),
  /** The box's inner dimensions, or the custom outer ones without a box, for the Confirm box row. */
  dimensions: Size.nullable(),
  /** The box's outer dimensions (its inner ones when unset), or the custom ones without a box. */
  outerDimensions: Size.nullable(),
  trips: z.array(QaTrip),
  /** By `Settings.qaBoxConfirm`, read live. */
  boxConfirmRequired: z.boolean(),
  boxConfirmed: z.object({ by: z.string().nullable(), at: z.date() }).nullable(),
  rows: z.array(QaRow),
  /** The package's live label, or its latest attempt when none is live. */
  label: QaLabel.nullable(),
  /** Every rate fetched for the package, cheapest first, for the rates table. */
  rates: z.array(QaRate),
  /** The selected rate, for the drawer, with QA's reason for it when it isn't the cheapest. */
  selectedRate: z
    .object({
      carrierCode: z.string(),
      serviceName: z.string(),
      amountCents: z.number().int(),
      reason: RateSelectionReason.nullable(),
      note: z.string().nullable(),
    })
    .nullable(),
  noteCount: z.number().int(),
});
export type QaPackage = z.infer<typeof QaPackage>;

export const QaPurchase = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("idle") }),
  z.object({ kind: z.literal("purchasing"), bought: z.number().int(), total: z.number().int() }),
  z.object({ kind: z.literal("failed"), packages: z.array(z.number().int()) }),
]);
export type QaPurchase = z.infer<typeof QaPurchase>;

const Unmet = z.object({
  messageKey: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
});

/** What every QA write returns, and the part of the screen that changes with it. */
export const QaResult = z.object({
  packages: z.array(QaPackage),
  /**
   * QA before packing (pick → QA → pack zones): the picked lines to verify, one row per line, its
   * `id` the line's. `quantity` is the units picked; `packedBy` and `lots` are empty until packing.
   * Empty in a zone that packs before QA, which verifies `packages` instead.
   */
  lines: z.array(QaRow),
  /** Open Critical issues that name neither a line nor a package. */
  orderIssueIds: z.array(Id),
  purchase: QaPurchase,
  /** What still stops the order leaving QA; empty when it can. Freight asks no rate or label. */
  unmet: z.array(Unmet),
});
export type QaResult = z.infer<typeof QaResult>;

export const QaView = QaResult.extend({
  order: OrderDetail,
  /** The order's zone's: in `FREIGHT` QA verifies items only, with no rates or labels. */
  shippingMode: ShippingMode,
  /** `PICK_QA_PACK`: QA verifies `lines`, before packing; otherwise `packages`. */
  stageOrder: StageOrder,
  customerNote: z.string().nullable(),
});
export type QaView = z.infer<typeof QaView>;

/** The row to tap: a package row, or (QA before packing) a picked line. Exactly one of the two. */
export const SetVerifiedInput = z
  .object({
    packageItemId: Id.optional(),
    orderItemId: Id.optional(),
    /** True verifies the row in full; false clears it. */
    verified: z.boolean(),
    /** A retried tap must not audit twice. */
    idempotencyKey: IdempotencyKey,
  })
  .refine((input) => (input.packageItemId === undefined) !== (input.orderItemId === undefined), {
    path: ["packageItemId"],
    message: "errors.field.required",
  });
export type SetVerifiedInput = z.infer<typeof SetVerifiedInput>;

/** A note is only for reason OTHER. */
const noteNeedsOther = (input: { reason?: RateSelectionReason | null; note?: string }) =>
  input.note === undefined || input.reason === "OTHER";
const noteNeedsOtherIssue = { path: ["note"], message: "errors.qa.reasonNoteNeedsOther" };

export const SelectRateInput = z
  .object({
    packageId: Id,
    rateId: Id,
    /** Only for a rate that isn't the cheapest one that can be bought. */
    reason: RateSelectionReason.optional(),
    note: RateSelectionNote.optional(),
  })
  .refine(noteNeedsOther, noteNeedsOtherIssue);
export type SelectRateInput = z.infer<typeof SelectRateInput>;

/** Adds, changes or (null) clears the reason for the package's selected rate. */
export const SetRateSelectionReasonInput = z
  .object({
    packageId: Id,
    /** The rate the reason is for: refused when another one was selected meanwhile. */
    rateId: Id,
    reason: RateSelectionReason.nullable(),
    note: RateSelectionNote.optional(),
  })
  .refine(noteNeedsOther, noteNeedsOtherIssue);
export type SetRateSelectionReasonInput = z.infer<typeof SetRateSelectionReasonInput>;
export const ScanVerifyInput = z.object({
  orderId: Id,
  /**
   * The package the scanner is pointed at: the card the user touched last. Absent when QA comes
   * before packing, where scans verify the picked lines.
   */
  packageId: Id.optional(),
  /** What the scanner typed: a barcode or SKU, matched like picking's. */
  code: z.string().trim().min(1).max(200),
  /** One per physical scan, so a retried request doesn't count the unit twice. */
  scanId: IdempotencyKey,
});
export type ScanVerifyInput = z.infer<typeof ScanVerifyInput>;

export const VoidLabelInput = z.object({
  labelId: Id,
  reason: z.string().trim().min(1).max(500),
});
export type VoidLabelInput = z.infer<typeof VoidLabelInput>;

export const MarkLabelNotBoughtInput = z.object({
  labelId: Id,
  /** What was checked at the provider; kept in the audit trail. */
  reason: z.string().trim().min(1).max(500),
});
export type MarkLabelNotBoughtInput = z.infer<typeof MarkLabelNotBoughtInput>;

/** Replace a lot at QA: a new lot for the same box line, with the old one's units. */
export const QaReplaceLotInput = z.object({
  lotId: Id,
  /** A printed lot number (`BASE1234.A12A0124`) or a lot label's QR code. */
  code: z.string().trim().min(1).max(200),
  /** One per physical scan, so a retried request doesn't replace twice. */
  scanId: IdempotencyKey,
});
export type QaReplaceLotInput = z.infer<typeof QaReplaceLotInput>;

export const QaLotIdInput = z.object({ lotId: Id });
export type QaLotIdInput = z.infer<typeof QaLotIdInput>;

export const AcknowledgeCheckInput = z.object({ tripId: Id });
export type AcknowledgeCheckInput = z.infer<typeof AcknowledgeCheckInput>;

export const ConfirmBoxInput = z.object({ packageId: Id });
export type ConfirmBoxInput = z.infer<typeof ConfirmBoxInput>;

export const qa = {
  screen: base
    .route({
      method: "GET",
      path: "/orders/{orderId}/qa",
      tags,
      summary: "The QA screen: packages, rows with verification, labels and what's still missing",
    })
    .input(z.object({ orderId: Id }))
    .output(QaView),
  setVerified: base
    .route({
      method: "POST",
      path: "/package-items/{packageItemId}/verified",
      tags,
      summary: "Verify a package row in full, or clear it",
    })
    .input(SetVerifiedInput)
    .output(QaResult),
  selectRate: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/rates/{rateId}/select",
      tags,
      summary: "Select another of the package's rates",
    })
    .input(SelectRateInput)
    .output(QaResult),
  setRateSelectionReason: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/selected-rate/reason",
      tags,
      summary: "Add, change or clear why the package's selected rate isn't the cheapest",
    })
    .input(SetRateSelectionReasonInput)
    .output(QaResult),
  scan: base
    .route({
      method: "POST",
      path: "/orders/{orderId}/qa/scan",
      tags,
      summary: "Scan a product in a package: one more verified unit of the first row that needs it",
    })
    .input(ScanVerifyInput)
    .output(QaResult),
  voidLabel: base
    .route({
      method: "POST",
      path: "/labels/{labelId}/void",
      tags,
      summary: "Void a bought label of an order in QA, with a reason",
    })
    .input(VoidLabelInput)
    .output(QaResult),
  markLabelNotBought: base
    .route({
      method: "POST",
      path: "/labels/{labelId}/not-bought",
      tags,
      summary: "Release a purchase nobody could confirm, once the provider has no label for it",
    })
    .input(MarkLabelNotBoughtInput)
    .output(QaResult),
  replaceLot: base
    .route({
      method: "POST",
      path: "/package-lots/{lotId}/qa-replace",
      tags,
      summary: "Replace a lot at QA with another lot of the same item, keeping its units",
    })
    .input(QaReplaceLotInput)
    .output(QaResult),
  removeLot: base
    .route({
      method: "POST",
      path: "/package-lots/{lotId}/qa-remove",
      tags,
      summary: "Remove a lot at QA; its units go to the box line's default lot",
    })
    .input(QaLotIdInput)
    .output(QaResult),
  acknowledgeCheck: base
    .route({
      method: "POST",
      path: "/pack-check-trips/{tripId}/acknowledge",
      tags,
      summary: "Acknowledge a packing check trip saved on a package",
    })
    .input(AcknowledgeCheckInput)
    .output(QaResult),
  confirmBox: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/confirm-box",
      tags,
      summary: "Confirm the package's physical box, acknowledging its box-related trips",
    })
    .input(ConfirmBoxInput)
    .output(QaResult),
};
