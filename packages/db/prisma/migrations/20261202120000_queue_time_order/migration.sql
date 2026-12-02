-- The QA queue sorts by time entered QA and the Ready queue and label prints by time entered
-- Ready, each oldest or newest first (issues #277, #281).
CREATE TYPE "time_order" AS ENUM ('OLDEST_FIRST', 'NEWEST_FIRST');

ALTER TABLE "settings"
  ADD COLUMN "qa_queue_order" "time_order" NOT NULL DEFAULT 'OLDEST_FIRST',
  ADD COLUMN "ready_queue_order" "time_order" NOT NULL DEFAULT 'OLDEST_FIRST';

CREATE INDEX "orders_zone_id_status_status_changed_at_idx" ON "orders"("zone_id", "status", "status_changed_at");
