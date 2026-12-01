-- AlterTable
ALTER TABLE "settings" ADD COLUMN     "pick_group_catch_all_name" TEXT,
ADD COLUMN     "pick_groups_allow_multiple" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "pick_groups" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "filters" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pick_groups_pkey" PRIMARY KEY ("id")
);

-- Hand-written (SPEC-picking A2): keep these when editing the migration. Prisma can't express them.
-- Group names are unique ignoring case.
CREATE UNIQUE INDEX "pick_groups_name_lower" ON "pick_groups" (lower("name"));

-- A group has 1 to 10 filters, stored as a JSON array (CASE, so a non-array fails instead of erroring).
ALTER TABLE "pick_groups" ADD CONSTRAINT "pick_groups_filters_count" CHECK (
  CASE WHEN jsonb_typeof("filters") = 'array'
    THEN jsonb_array_length("filters") BETWEEN 1 AND 10
    ELSE false
  END
);

-- The catch-all's name, when set, is 1 to 60 characters.
ALTER TABLE "settings" ADD CONSTRAINT "settings_pick_group_catch_all_name_length"
  CHECK ("pick_group_catch_all_name" IS NULL OR char_length("pick_group_catch_all_name") BETWEEN 1 AND 60);
