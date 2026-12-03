-- SPEC-picking A3: which orders a pick group takes. Existing groups keep A2's "any line matches".
CREATE TYPE "pick_group_match" AS ENUM ('ANY', 'ALL');

ALTER TABLE "pick_groups" ADD COLUMN "match" "pick_group_match" NOT NULL DEFAULT 'ANY';
