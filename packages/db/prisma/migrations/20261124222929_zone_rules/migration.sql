-- CreateTable
CREATE TABLE "zone_rules" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL,
    "zone_id" UUID NOT NULL,
    "conditions" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "zone_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "zone_rules_zone_id_idx" ON "zone_rules"("zone_id");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_zone_rule_id_fkey" FOREIGN KEY ("zone_rule_id") REFERENCES "zone_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "zone_rules" ADD CONSTRAINT "zone_rules_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "zones"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma can't express. Keep them when regenerating.
-- ---------------------------------------------------------------------------

-- A rule has 1–5 conditions, all of which must match (contracts' ZoneRuleCondition).
ALTER TABLE "zone_rules" ADD CONSTRAINT "zone_rules_conditions_count"
  CHECK (jsonb_typeof("conditions") = 'array' AND jsonb_array_length("conditions") BETWEEN 1 AND 5);
