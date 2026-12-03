-- CreateEnum
CREATE TYPE "kit_resolution" AS ENUM ('AUTO', 'MANUAL');

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "kit_id" UUID,
ADD COLUMN     "kit_resolution" "kit_resolution",
ADD COLUMN     "kit_version" INTEGER,
ADD COLUMN     "sold_as_id" UUID,
ALTER COLUMN "woo_line_item_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "kits" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "source_product_id" UUID,
    "source_variation_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "kits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kit_components" (
    "id" UUID NOT NULL,
    "kit_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "variation_id" UUID,
    "quantity" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "kit_components_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kit_components_kit_id_idx" ON "kit_components"("kit_id");

-- CreateIndex
CREATE INDEX "kit_components_product_id_idx" ON "kit_components"("product_id");

-- CreateIndex
CREATE INDEX "kit_components_variation_id_idx" ON "kit_components"("variation_id");

-- CreateIndex
CREATE INDEX "order_items_sold_as_id_idx" ON "order_items"("sold_as_id");

-- CreateIndex
CREATE INDEX "order_items_kit_id_idx" ON "order_items"("kit_id");

-- AddForeignKey
ALTER TABLE "kits" ADD CONSTRAINT "kits_source_product_id_fkey" FOREIGN KEY ("source_product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kits" ADD CONSTRAINT "kits_source_variation_id_fkey" FOREIGN KEY ("source_variation_id") REFERENCES "product_variations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kit_components" ADD CONSTRAINT "kit_components_kit_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kit_components" ADD CONSTRAINT "kit_components_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kit_components" ADD CONSTRAINT "kit_components_variation_id_fkey" FOREIGN KEY ("variation_id") REFERENCES "product_variations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_sold_as_id_fkey" FOREIGN KEY ("sold_as_id") REFERENCES "order_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_kit_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written (SPEC-kits "Schema additions"): keep these when editing the migration. Prisma can't express them.
-- A kit's source is a product or a variation, never both.
ALTER TABLE "kits" ADD CONSTRAINT "kits_one_source"
  CHECK ("source_product_id" IS NULL OR "source_variation_id" IS NULL);
ALTER TABLE "kits" ADD CONSTRAINT "kits_version_positive" CHECK ("version" >= 1);
ALTER TABLE "kits" ADD CONSTRAINT "kits_name_length" CHECK (char_length("name") BETWEEN 1 AND 120);

-- One active kit per source, and active kit names are unique ignoring case. Archived kits don't count.
CREATE UNIQUE INDEX "kits_active_source_product" ON "kits" ("source_product_id")
  WHERE "archived_at" IS NULL;
CREATE UNIQUE INDEX "kits_active_source_variation" ON "kits" ("source_variation_id")
  WHERE "archived_at" IS NULL;
CREATE UNIQUE INDEX "kits_active_name_lower" ON "kits" (lower("name")) WHERE "archived_at" IS NULL;

-- 1…99 of each component, and the same product and variation at most once per kit.
ALTER TABLE "kit_components" ADD CONSTRAINT "kit_components_quantity_range"
  CHECK ("quantity" BETWEEN 1 AND 99);
-- An expression index (no variation as the nil uuid), so Prisma's diff leaves it alone.
CREATE UNIQUE INDEX "kit_components_kit_item" ON "kit_components"
  ("kit_id", "product_id", COALESCE("variation_id", '00000000-0000-0000-0000-000000000000'::uuid));

-- A component line has no store line id and no kit of its own; a line without a store line id is a
-- component line (until `inserts` widens it).
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_component_line"
  CHECK ("sold_as_id" IS NULL OR ("woo_line_item_id" IS NULL AND "kit_id" IS NULL));
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_store_line_or_component"
  CHECK ("woo_line_item_id" IS NOT NULL OR "sold_as_id" IS NOT NULL);
-- A sold-as line records the kit version that built it.
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_kit_version"
  CHECK (("kit_id" IS NULL) = ("kit_version" IS NULL));
