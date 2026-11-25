-- SPEC-zones "Pallets": a package is a parcel box or a freight pallet.
CREATE TYPE "package_kind" AS ENUM ('BOX', 'PALLET');

ALTER TABLE "packages" ADD COLUMN "kind" "package_kind" NOT NULL DEFAULT 'BOX';

-- Hand-written: a pallet has no box, and its dimensions and weight are always typed.
ALTER TABLE "packages" ADD CONSTRAINT "packages_pallet_shape_check" CHECK (
  "kind" <> 'PALLET' OR (
    "box_id" IS NULL
    AND "length_in" IS NOT NULL AND "width_in" IS NOT NULL AND "height_in" IS NOT NULL
    AND "weight_oz" IS NOT NULL
  )
);
