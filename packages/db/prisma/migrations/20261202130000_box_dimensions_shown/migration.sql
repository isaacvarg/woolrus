-- Which box dimensions QA shows beside the box's name: inside (what fits) or outside (what the
-- carrier measures).
CREATE TYPE "box_dimensions_shown" AS ENUM ('INSIDE', 'OUTSIDE');

ALTER TABLE "settings"
  ADD COLUMN "box_dimensions_shown" "box_dimensions_shown" NOT NULL DEFAULT 'INSIDE';
