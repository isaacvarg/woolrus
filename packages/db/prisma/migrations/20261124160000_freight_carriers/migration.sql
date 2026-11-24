-- CreateEnum
CREATE TYPE "freight_note_mode" AS ENUM ('ASK', 'AUTO');

-- AlterEnum
ALTER TYPE "role" ADD VALUE 'SCHEDULER';

-- AlterTable
ALTER TABLE "settings" ADD COLUMN     "freight_note_mode" "freight_note_mode" NOT NULL DEFAULT 'ASK',
ADD COLUMN     "freight_print_together" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "freight_require_placards" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "freight_carriers" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "tracking_url" TEXT,
    "ast_provider" TEXT,
    "note_template" TEXT,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "freight_carriers_pkey" PRIMARY KEY ("id")
);

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma can't express. Keep them when regenerating.
-- ---------------------------------------------------------------------------

-- Names are unique among unarchived carriers, ignoring case; an archived carrier frees its name.
CREATE UNIQUE INDEX "freight_carriers_name_active_key" ON "freight_carriers" (lower("name")) WHERE "archived_at" IS NULL;
