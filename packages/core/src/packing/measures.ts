import type { PackageMeasures, PackageSize } from "@woolrus/contracts";
import type { Prisma } from "@woolrus/db";

// A package's kind, box, size and weight as every read shows them (order detail, shipping, QA).
// Select `packageMeasuresSelect` on the package and pass the row to `toPackageMeasures`.

export const packageMeasuresSelect = {
  kind: true,
  weightOz: true,
  lengthIn: true,
  widthIn: true,
  heightIn: true,
  box: {
    select: {
      name: true,
      lengthIn: true,
      widthIn: true,
      heightIn: true,
      outerLengthIn: true,
      outerWidthIn: true,
      outerHeightIn: true,
    },
  },
} as const satisfies Prisma.PackageSelect;

type Sized = {
  lengthIn: Prisma.Decimal | null;
  widthIn: Prisma.Decimal | null;
  heightIn: Prisma.Decimal | null;
};

type MeasuredPackage = Prisma.PackageGetPayload<{ select: typeof packageMeasuresSelect }>;

export function sizeOf({ lengthIn, widthIn, heightIn }: Sized): PackageSize | null {
  return lengthIn && widthIn && heightIn
    ? { lengthIn: lengthIn.toNumber(), widthIn: widthIn.toNumber(), heightIn: heightIn.toNumber() }
    : null;
}

export function toPackageMeasures(pkg: MeasuredPackage): PackageMeasures {
  const { box } = pkg;
  return {
    kind: pkg.kind,
    boxName: box?.name ?? null,
    weightOz: pkg.weightOz === null ? null : pkg.weightOz.toNumber(),
    dimensions: sizeOf(box ?? pkg),
    outerDimensions: box
      ? sizeOf({
          lengthIn: box.outerLengthIn ?? box.lengthIn,
          widthIn: box.outerWidthIn ?? box.widthIn,
          heightIn: box.outerHeightIn ?? box.heightIn,
        })
      : sizeOf(pkg),
  };
}
