-- A station's own idle lock (SPEC-identity A4): null follows settings.station_idle_lock_minutes,
-- 0 is Never, 1–120 is minutes.
ALTER TABLE "stations" ADD COLUMN "idle_lock_minutes" INTEGER;

ALTER TABLE "stations" ADD CONSTRAINT "stations_idle_lock_minutes_check"
  CHECK ("idle_lock_minutes" IS NULL OR "idle_lock_minutes" BETWEEN 0 AND 120);
