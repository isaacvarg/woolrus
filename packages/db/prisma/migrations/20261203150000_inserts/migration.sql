-- CreateEnum
CREATE TYPE "insert_outcome" AS ENUM ('ADDED', 'NOT_MATCHED', 'CHANCE', 'CAP', 'OUT_OF_STOCK', 'EXCLUSIVE', 'REMOVED');

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "insert_rule_id" UUID,
ADD COLUMN     "inserted_by_id" UUID;

-- CreateTable
CREATE TABLE "insert_rules" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "position" INTEGER NOT NULL,
    "kit_id" UUID,
    "product_id" UUID,
    "variation_id" UUID,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "starts_at" TIMESTAMPTZ(3),
    "ends_at" TIMESTAMPTZ(3),
    "conditions" JSONB NOT NULL DEFAULT '[]',
    "chance_percent" INTEGER NOT NULL DEFAULT 100,
    "first_order_only" BOOLEAN NOT NULL DEFAULT false,
    "max_per_24h" INTEGER,
    "max_per_7d" INTEGER,
    "max_total" INTEGER,
    "only_in_stock" BOOLEAN NOT NULL DEFAULT false,
    "exclusive" BOOLEAN NOT NULL DEFAULT false,
    "customs_value_cents" INTEGER NOT NULL DEFAULT 100,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "insert_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "insert_decisions" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "outcome" "insert_outcome" NOT NULL,
    "cap" TEXT,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "order_item_id" UUID,
    "actor_id" UUID,
    "reason" TEXT,

    CONSTRAINT "insert_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "insert_rules_kit_id_idx" ON "insert_rules"("kit_id");

-- CreateIndex
CREATE INDEX "insert_rules_product_id_idx" ON "insert_rules"("product_id");

-- CreateIndex
CREATE INDEX "insert_rules_variation_id_idx" ON "insert_rules"("variation_id");

-- CreateIndex
CREATE UNIQUE INDEX "insert_decisions_order_item_id_key" ON "insert_decisions"("order_item_id");

-- CreateIndex
CREATE INDEX "insert_decisions_rule_id_outcome_decided_at_idx" ON "insert_decisions"("rule_id", "outcome", "decided_at");

-- CreateIndex
CREATE UNIQUE INDEX "insert_decisions_order_id_rule_id_key" ON "insert_decisions"("order_id", "rule_id");

-- CreateIndex
CREATE INDEX "order_items_insert_rule_id_idx" ON "order_items"("insert_rule_id");

-- AddForeignKey
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_kit_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_variation_id_fkey" FOREIGN KEY ("variation_id") REFERENCES "product_variations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "insert_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_insert_rule_id_fkey" FOREIGN KEY ("insert_rule_id") REFERENCES "insert_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_inserted_by_id_fkey" FOREIGN KEY ("inserted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;



-- Hand-written (SPEC-inserts "Schema additions"): keep these when editing the migration. Prisma can't express them.
-- A rule adds a kit or a product (optionally one of its variations), never both and never neither.
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_kit_or_product"
  CHECK (("kit_id" IS NULL) <> ("product_id" IS NULL));
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_variation_of_product"
  CHECK ("variation_id" IS NULL OR "product_id" IS NOT NULL);
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_name_length"
  CHECK (char_length("name") BETWEEN 1 AND 120);
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_quantity_range"
  CHECK ("quantity" BETWEEN 1 AND 20);
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_chance_range"
  CHECK ("chance_percent" BETWEEN 1 AND 100);
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_caps_positive"
  CHECK (("max_per_24h" IS NULL OR "max_per_24h" >= 1)
     AND ("max_per_7d" IS NULL OR "max_per_7d" >= 1)
     AND ("max_total" IS NULL OR "max_total" >= 1));
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_customs_value_range"
  CHECK ("customs_value_cents" BETWEEN 0 AND 10000);
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_window_order"
  CHECK ("starts_at" IS NULL OR "ends_at" IS NULL OR "starts_at" <= "ends_at");
ALTER TABLE "insert_rules" ADD CONSTRAINT "insert_rules_revision_positive" CHECK ("revision" >= 1);
-- Active rule names are unique ignoring case. Archived rules don't count.
CREATE UNIQUE INDEX "insert_rules_active_name_lower" ON "insert_rules" (lower("name"))
  WHERE "archived_at" IS NULL;

-- A decision names its cap (only on CAP), points at its line only when ADDED, and a removal carries
-- its reason.
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_cap"
  CHECK ((("outcome" = 'CAP') = ("cap" IS NOT NULL))
     AND ("cap" IS NULL OR "cap" IN ('per24h', 'per7d', 'total')));
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_line_when_added"
  CHECK ("order_item_id" IS NULL OR "outcome" = 'ADDED');
ALTER TABLE "insert_decisions" ADD CONSTRAINT "insert_decisions_removed_reason"
  CHECK (("outcome" = 'REMOVED') = ("reason" IS NOT NULL));

-- Widens the kits CHECK: a line without a store line id is a component line or an inserted line.
ALTER TABLE "order_items" DROP CONSTRAINT "order_items_store_line_or_component";
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_store_line_or_component"
  CHECK ("woo_line_item_id" IS NOT NULL OR "sold_as_id" IS NOT NULL
      OR "insert_rule_id" IS NOT NULL OR "inserted_by_id" IS NOT NULL);
-- An inserted line stays off the store: no store line id, and it isn't a component of another line
-- (a kit insert's components point at it through `sold_as_id` and carry no insert of their own).
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_inserted_off_store"
  CHECK (("insert_rule_id" IS NULL AND "inserted_by_id" IS NULL)
      OR ("woo_line_item_id" IS NULL AND "sold_as_id" IS NULL));
