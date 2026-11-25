-- CreateTable
CREATE TABLE "user_zones" (
    "user_id" UUID NOT NULL,
    "zone_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_zones_pkey" PRIMARY KEY ("user_id","zone_id")
);

-- CreateIndex
CREATE INDEX "user_zones_zone_id_idx" ON "user_zones"("zone_id");

-- AddForeignKey
ALTER TABLE "user_zones" ADD CONSTRAINT "user_zones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_zones" ADD CONSTRAINT "user_zones_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "zones"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written (SPEC-zones "Zone access"): every existing user works in Standard, the default zone,
-- as they did before zones. Admins need no rows, but get one too, so a later demotion keeps them in
-- Standard. `zones/access-backfill.test.ts` replays the section between the markers.
-- backfill:begin
INSERT INTO "user_zones" ("user_id", "zone_id")
SELECT u.id, z.id FROM "users" u CROSS JOIN "zones" z WHERE z.is_default
ON CONFLICT DO NOTHING;
-- backfill:end
