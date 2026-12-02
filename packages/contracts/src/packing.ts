import { z } from "zod";
import { base, Id, IdempotencyKey, Inches, Ounces } from "./base";
import { Box, BoxGroup } from "./boxes";
import { LotChoices, LotDto } from "./lumexia";
import { ExpectedVersion, LineAttribute, OrderDetail } from "./orders";
import { PackApprovalInput, Trip } from "./pack-checks";
import { ShippingMode } from "./zones";

// Packing (SPEC-packing "API"). Package writes need the order in Packing and the caller's live
// claim. Units move by adding or subtracting, so the client sends them one at a time per line.

const tags = ["Packing"];

/** A package's box: one of the active boxes, or custom outer dimensions. */
export const PackageBoxInput = z.union([
  z.object({ boxId: Id }),
  z.object({ lengthIn: Inches, widthIn: Inches, heightIn: Inches }),
]);
export type PackageBoxInput = z.infer<typeof PackageBoxInput>;

const Dimensions = z.object({ lengthIn: z.number(), widthIn: z.number(), heightIn: z.number() });

/** Where a line's units are: "4 in #1 · 2 in #2". */
export const PackedIn = z.object({
  packageId: Id,
  number: z.number().int(),
  quantity: z.number().int(),
});
export type PackedIn = z.infer<typeof PackedIn>;

/**
 * One member order's line behind a combined order's pack line (SPEC-combined-orders "Packing"): its
 * order chip, "#1234 ×2". Listed in fill order: the lead first, then by order date.
 */
export const PackLineOrder = z.object({
  orderItemId: Id,
  orderNumber: z.string(),
  quantity: z.number().int(),
  unassigned: z.number().int(),
});
export type PackLineOrder = z.infer<typeof PackLineOrder>;

/**
 * One card on the items side. `quantity` is what's left to pack after voids. In a combined order,
 * one card stands for the same product across members: the counts are summed, `id` is the member
 * line the next unit goes to, and `orders` lists the member lines (empty for an order alone).
 */
export const PackLine = z.object({
  id: Id,
  name: z.string(),
  sku: z.string().nullable(),
  imageUrl: z.string().nullable(),
  attributes: z.array(LineAttribute),
  substitutionNote: z.string().nullable(),
  quantity: z.number().int(),
  /** Units not in any package; never below 0. */
  unassigned: z.number().int(),
  /** Units packed beyond `quantity` (possible after a void); they must be unpacked. */
  tooMany: z.number().int(),
  packedIn: z.array(PackedIn),
  noteCount: z.number().int(),
  orders: z.array(PackLineOrder),
});
export type PackLine = z.infer<typeof PackLine>;

/** What the box suggestion says (SPEC-packing "Box suggestion"); it is never applied by itself. */
export const BoxSuggestion = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("box"), box: Box, estimatedWeightOz: z.number() }),
  /** No single box fits: "Needs more than one box". */
  z.object({ kind: z.literal("split") }),
  /** Products without dimensions or weight, by name. */
  z.object({ kind: z.literal("unknown"), missing: z.array(z.string()) }),
  /** Nothing to pack. */
  z.object({ kind: z.literal("none") }),
]);
export type BoxSuggestion = z.infer<typeof BoxSuggestion>;

export const PackageItemView = z.object({
  orderItemId: Id,
  name: z.string(),
  quantity: z.number().int(),
  /** In a combined order, the number of the order the line is on (its chip); null for an order alone. */
  orderNumber: z.string().nullable(),
  /** The line's product needs a Lumexia lot (read live from the lot rules). */
  needsLot: z.boolean(),
  /** Its lots, the default first; once there are any, they cover every unit. */
  lots: z.array(LotDto),
});
export type PackageItemView = z.infer<typeof PackageItemView>;

/** A parcel box, or a freight pallet (SPEC-zones "Pallets"): freight zones pack pallets only. */
export const PackageKind = z.enum(["BOX", "PALLET"]);
export type PackageKind = z.infer<typeof PackageKind>;

export const PlacardState = z.object({
  printedAt: z.date().nullable(),
  appliedAt: z.date().nullable(),
});
export type PlacardState = z.infer<typeof PlacardState>;

export const PackPackage = z.object({
  id: Id,
  number: z.number().int(),
  kind: PackageKind,
  /** The box, or null for custom dimensions. */
  box: Box.nullable(),
  /** Custom outer dimensions; null when the package has a box. */
  dimensions: Dimensions.nullable(),
  weightOz: z.number().nullable(),
  /** Why a weight above the box's max was kept; null within the max. */
  overrideReason: z.string().nullable(),
  /** The contents or box changed after weighing: re-weigh or confirm. Trips WEIGHT_STALE (decision 13). */
  weightStale: z.boolean(),
  /** The box was chosen by scanning its barcode; a tapped box trips BOX_NOT_SCANNED. */
  boxScanned: z.boolean(),
  /** Σ unit weight + the box's tare; null when any product has no weight. Never fills the field. */
  estimatedWeightOz: z.number().nullable(),
  /** The packing checks this package fails right now (SPEC-packing A1); computed, not stored. */
  trips: z.array(Trip),
  /** A box for this package's contents, for changing its box. */
  suggestion: BoxSuggestion,
  items: z.array(PackageItemView),
  units: z.number().int(),
  noteCount: z.number().int(),
  /**
   * A pallet's placard, when `Settings.freightRequirePlacards` is on (SPEC-freight "Require
   * placards"): printed by Admin or QA, then ticked Applied by the packer. Null otherwise.
   */
  placard: PlacardState.nullable(),
});
export type PackPackage = z.infer<typeof PackPackage>;

const Unmet = z.object({
  messageKey: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
});

export const PackView = z.object({
  order: OrderDetail,
  /** The order's zone's: `FREIGHT` packs pallets only, `CARRIER_LABELS` boxes only. */
  shippingMode: ShippingMode,
  customerNote: z.string().nullable(),
  /** Physical lines with something to pack, in pick order. */
  lines: z.array(PackLine),
  packages: z.array(PackPackage),
  /** A box for the units not in any package, for adding one. */
  suggestion: BoxSuggestion,
  /** The active boxes a packer can choose from. */
  boxes: z.array(Box),
  /** Every box group in the admin's order; the picker shows boxes under them (SPEC-packing A2). */
  boxGroups: z.array(BoxGroup),
  /**
   * What the packed gate still needs besides approval; empty when the order can complete, or can
   * with an approval when `blocking`.
   */
  unmet: z.array(Unmet),
  /** Some package has a trip set to block: completing needs a QA or Admin approval (SPEC-packing A1). */
  blocking: z.boolean(),
});
export type PackView = z.infer<typeof PackView>;

/** What every package write returns: both sides of the screen, in one round trip. */
export const PackResult = z.object({
  lines: z.array(PackLine),
  packages: z.array(PackPackage),
  /** A box for the units not in any package, for adding one. */
  suggestion: BoxSuggestion,
  /** As in `PackView`. */
  unmet: z.array(Unmet),
  blocking: z.boolean(),
});
export type PackResult = z.infer<typeof PackResult>;

/**
 * A new package's box: tapped, typed, or scanned by the barcode at its shelf. Core resolves the
 * barcode, so only a scan sets `boxScanned` (SPEC-packing A1 "Box barcodes").
 */
export const AddPackageBoxInput = z.union([
  PackageBoxInput,
  z.object({ barcode: z.string().trim().min(1).max(64) }),
]);
export type AddPackageBoxInput = z.infer<typeof AddPackageBoxInput>;

export const AddPackageInput = z.object({
  orderId: Id,
  box: AddPackageBoxInput,
  /** A retried request must not add a second package. */
  idempotencyKey: IdempotencyKey,
});
export type AddPackageInput = z.infer<typeof AddPackageInput>;

export const SetPackageBoxInput = z.object({ packageId: Id, box: PackageBoxInput });
export type SetPackageBoxInput = z.infer<typeof SetPackageBoxInput>;

export const PackageIdInput = z.object({ packageId: Id });
export type PackageIdInput = z.infer<typeof PackageIdInput>;

/** Ticks (or unticks) a printed pallet placard as applied to its pallet. */
export const SetPlacardAppliedInput = z.object({ packageId: Id, applied: z.boolean() });
export type SetPlacardAppliedInput = z.infer<typeof SetPlacardAppliedInput>;

/** Packages one order can hold: far above any real order, so a runaway client stops somewhere. */
export const MAX_PACKAGES_PER_ORDER = 50;

/** The heaviest parcel the carriers take (SPEC-packing assumption 6). */
export const MAX_PACKAGE_WEIGHT_OZ = 2400;

/** The heaviest freight pallet Woolrus records: 4,000 lb, well above a standard pallet's limit. */
export const MAX_PALLET_WEIGHT_OZ = 64_000;

export const SetWeightInput = z.object({
  packageId: Id,
  /** The gross weight of the packed box or pallet. Core holds a box to the parcel max. */
  weightOz: Ounces.max(MAX_PALLET_WEIGHT_OZ),
  /** Required when the weight is above the box's max; dropped otherwise. */
  overrideReason: z.string().trim().min(1).max(200).optional(),
});
export type SetWeightInput = z.infer<typeof SetWeightInput>;

/** A pallet's size and weight, typed by the packer every time: no presets, no scale. */
export const AddPalletInput = z.object({
  orderId: Id,
  lengthIn: Inches,
  widthIn: Inches,
  heightIn: Inches,
  weightOz: Ounces.max(MAX_PALLET_WEIGHT_OZ),
  /** A retried request must not add a second pallet. */
  idempotencyKey: IdempotencyKey,
});
export type AddPalletInput = z.infer<typeof AddPalletInput>;

export const PackUnitsInput = z.object({
  packageId: Id,
  orderItemId: Id,
  /** Defaults to one unit. Core checks the upper bound against what's unassigned or packed. */
  quantity: z.number().int().min(1).max(10_000).default(1),
});
// The input type: callers in core may leave `quantity` out, as the default applies on parse.
export type PackUnitsInput = z.input<typeof PackUnitsInput>;

export const ScanIntoPackageInput = z.object({
  packageId: Id,
  /** What the scanner typed: a barcode or SKU, matched like picking's. */
  code: z.string().trim().min(1).max(200),
  /** One per physical scan, so a retried request doesn't pack the unit twice. */
  scanId: IdempotencyKey,
});
export type ScanIntoPackageInput = z.infer<typeof ScanIntoPackageInput>;

export const ScanLotInput = z.object({
  packageId: Id,
  /** A printed lot number (`BASE1234.A12A0124`) or a lot label's QR code. */
  code: z.string().trim().min(1).max(200),
  /** One per physical scan, so a retried request doesn't move a unit twice. */
  scanId: IdempotencyKey,
  /** The box line chosen in **Which line?** after `errors.lumexia.chooseLine`. */
  packageItemId: Id.optional(),
});
export type ScanLotInput = z.infer<typeof ScanLotInput>;

export const LotChoicesInput = z.object({ packageId: Id, orderItemId: Id });
export type LotChoicesInput = z.infer<typeof LotChoicesInput>;

export const SetLotQuantityInput = z.object({
  lotId: Id,
  /** The lot's new count; the default lot gives or takes the difference. */
  quantity: z.number().int().min(1).max(100_000),
});
export type SetLotQuantityInput = z.infer<typeof SetLotQuantityInput>;

export const LotIdInput = z.object({ lotId: Id });
export type LotIdInput = z.infer<typeof LotIdInput>;

export const CompletePackInput = z.object({
  orderId: Id,
  expectedVersion: ExpectedVersion,
  /** Where the packer goes next: the Packing queue, or the next unclaimed Packing order. */
  after: z.enum(["queue", "next"]),
  /** A QA or Admin user's say-so for the blocking trips (SPEC-packing A1); ignored when none block. */
  approval: PackApprovalInput.optional(),
});
export type CompletePackInput = z.infer<typeof CompletePackInput>;

export const CompletePackResult = z.object({
  /** The order `after: "next"` claimed; null otherwise, or when the Packing queue was empty. */
  nextOrderId: Id.nullable(),
});
export type CompletePackResult = z.infer<typeof CompletePackResult>;

export const packing = {
  view: base
    .route({
      method: "GET",
      path: "/orders/{orderId}/pack",
      tags,
      summary: "The pack screen: lines, packages, boxes and what's still missing",
    })
    .input(z.object({ orderId: Id }))
    .output(PackView),
  addPackage: base
    .route({
      method: "POST",
      path: "/orders/{orderId}/packages",
      tags,
      summary: "Add a package with an active box or custom dimensions",
    })
    .input(AddPackageInput)
    .output(PackResult),
  addPallet: base
    .route({
      method: "POST",
      path: "/orders/{orderId}/pallets",
      tags,
      summary: "Add a pallet with its typed dimensions and weight (freight zones only)",
    })
    .input(AddPalletInput)
    .output(PackResult),
  setBox: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/box",
      tags,
      summary: "Change a package's box or custom dimensions",
    })
    .input(SetPackageBoxInput)
    .output(PackResult),
  deletePackage: base
    .route({
      method: "DELETE",
      path: "/packages/{packageId}",
      tags,
      summary: "Delete a package; its units return to unassigned",
    })
    .input(PackageIdInput)
    .output(PackResult),
  setWeight: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/weight",
      tags,
      summary: "Set a package's weight; above its box's max it needs a reason",
    })
    .input(SetWeightInput)
    .output(PackResult),
  setPlacardApplied: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/placard-applied",
      tags,
      summary: "Tick a pallet's printed placard as applied, or untick it",
    })
    .input(SetPlacardAppliedInput)
    .output(PackResult),
  packUnits: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/pack",
      tags,
      summary: "Put units of a line into a package",
    })
    .input(PackUnitsInput)
    .output(PackResult),
  unpackUnits: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/unpack",
      tags,
      summary: "Take units of a line out of a package",
    })
    .input(PackUnitsInput)
    .output(PackResult),
  packRemaining: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/pack-remaining",
      tags,
      summary: "Put every unassigned unit into a package",
    })
    .input(PackageIdInput)
    .output(PackResult),
  scan: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/scan",
      tags,
      summary: "Scan a product into a package: one unit of the first matching line",
    })
    .input(ScanIntoPackageInput)
    .output(PackResult),
  scanLot: base
    .route({
      method: "POST",
      path: "/packages/{packageId}/scan-lot",
      tags,
      summary: "Scan a Lumexia lot into a package's box line for that lot's item (the split rule)",
    })
    .input(ScanLotInput)
    .output(PackResult),
  lotChoices: base
    .route({
      method: "GET",
      path: "/packages/{packageId}/lines/{orderItemId}/lot-choices",
      tags,
      summary: "A box line's Lumexia lots, newest first, for picking one instead of scanning",
    })
    .input(LotChoicesInput)
    .output(LotChoices),
  setLotQuantity: base
    .route({
      method: "PUT",
      path: "/package-lots/{lotId}/quantity",
      tags,
      summary:
        "Change a lot's count on its box line; the default lot gives or takes the difference",
    })
    .input(SetLotQuantityInput)
    .output(PackResult),
  removeLot: base
    .route({
      method: "DELETE",
      path: "/package-lots/{lotId}",
      tags,
      summary: "Remove a lot from its box line; its units go to the default lot",
    })
    .input(LotIdInput)
    .output(PackResult),
  complete: base
    .route({
      method: "POST",
      path: "/orders/{orderId}/complete-pack",
      tags,
      summary: "Complete packing, then go back to the queue or claim the next Packing order",
    })
    .input(CompletePackInput)
    .output(CompletePackResult),
};
