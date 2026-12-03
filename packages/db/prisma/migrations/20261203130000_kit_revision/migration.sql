-- AlterTable: every save bumps `revision` (the editor's optimistic check); `version` still only
-- moves when the components change (what built a line's components).
ALTER TABLE "kits" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;
