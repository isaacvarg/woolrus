-- CreateEnum
CREATE TYPE "stage_order" AS ENUM ('PICK_PACK_QA', 'PICK_QA_PACK');

-- CreateEnum
CREATE TYPE "shipping_mode" AS ENUM ('CARRIER_LABELS', 'FREIGHT');

-- CreateEnum
CREATE TYPE "zone_source" AS ENUM ('DEFAULT', 'RULE', 'MANUAL');

-- CreateTable
CREATE TABLE "zones" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "stage_order" "stage_order" NOT NULL,
    "shipping_mode" "shipping_mode" NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "zones_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "zone_id" UUID,
ADD COLUMN     "zone_rule_id" UUID,
ADD COLUMN     "zone_source" "zone_source" NOT NULL DEFAULT 'DEFAULT';

-- ---------------------------------------------------------------------------
-- Backfill (SPEC-zones "Schema additions"): the built-in Standard zone is the default, and every
-- existing order lands in it with zone_source DEFAULT before the column becomes required.
-- Prisma makes ids UUIDv7 in the app; Postgres 17 has no uuidv7(), and one random id is fine.
-- zones/backfill.test.ts replays this section.
-- ---------------------------------------------------------------------------
-- backfill:begin
INSERT INTO "zones" ("id", "name", "position", "stage_order", "shipping_mode", "is_default", "updated_at")
VALUES (gen_random_uuid(), 'Standard', 0, 'PICK_PACK_QA', 'CARRIER_LABELS', true, CURRENT_TIMESTAMP);

UPDATE "orders" SET "zone_id" = (SELECT "id" FROM "zones" WHERE "is_default"), "zone_source" = 'DEFAULT';

ALTER TABLE "orders" ALTER COLUMN "zone_id" SET NOT NULL;
-- backfill:end

-- CreateIndex
CREATE INDEX "orders_zone_id_status_idx" ON "orders"("zone_id", "status");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "zones"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma can't express. Keep them when regenerating.
-- ---------------------------------------------------------------------------

-- Exactly one default zone (Standard); core reads it as "the" default.
CREATE UNIQUE INDEX "zones_one_default" ON "zones" ("is_default") WHERE "is_default";

-- Names are unique among unarchived zones, ignoring case; an archived zone frees its name.
CREATE UNIQUE INDEX "zones_name_active_key" ON "zones" (lower("name")) WHERE "archived_at" IS NULL;

-- The default zone can't be archived.
ALTER TABLE "zones" ADD CONSTRAINT "zones_default_not_archived"
  CHECK (NOT "is_default" OR "archived_at" IS NULL);

-- Carrier labels need QA after packing: QA buys labels for packed packages.
ALTER TABLE "zones" ADD CONSTRAINT "zones_labels_need_pack_before_qa"
  CHECK (NOT ("stage_order" = 'PICK_QA_PACK' AND "shipping_mode" = 'CARRIER_LABELS'));
