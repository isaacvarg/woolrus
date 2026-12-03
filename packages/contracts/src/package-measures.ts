import { z } from "zod";

// What a package is and how big and heavy it is, read the same way wherever a package is shown
// (order detail, shipping, QA). Its own file so `orders` and `carriers` can use it without
// importing `packing`, which imports them.

export const PackageKind = z.enum(["BOX", "PALLET"]);
export type PackageKind = z.infer<typeof PackageKind>;

export const PackageSize = z.object({
  lengthIn: z.number(),
  widthIn: z.number(),
  heightIn: z.number(),
});
export type PackageSize = z.infer<typeof PackageSize>;

export const PackageMeasures = z.object({
  kind: PackageKind,
  /** Null for a custom size or a pallet. */
  boxName: z.string().nullable(),
  weightOz: z.number().nullable(),
  /** The box's inner dimensions, or the custom ones without a box. */
  dimensions: PackageSize.nullable(),
  /** The box's outer dimensions (its inner ones when unset), or the custom ones without a box. */
  outerDimensions: PackageSize.nullable(),
});
export type PackageMeasures = z.infer<typeof PackageMeasures>;
