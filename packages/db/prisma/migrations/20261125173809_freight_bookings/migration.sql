-- CreateEnum
CREATE TYPE "freight_booking_status" AS ENUM ('NEEDS_QUOTE', 'BOOKED', 'PICKED_UP', 'CANCELLED');

-- CreateTable
CREATE TABLE "freight_bookings" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "status" "freight_booking_status" NOT NULL DEFAULT 'NEEDS_QUOTE',
    "requote_needed" BOOLEAN NOT NULL DEFAULT false,
    "carrier_id" UUID,
    "cost_cents" INTEGER,
    "currency" CHAR(3) NOT NULL,
    "bol_number" TEXT,
    "pickup_date" DATE,
    "quote_ref" TEXT,
    "scheduler_notes" TEXT,
    "note_draft" TEXT,
    "note_draft_edited" BOOLEAN NOT NULL DEFAULT false,
    "note_id" UUID,
    "booked_by_id" UUID,
    "booked_at" TIMESTAMPTZ(3),
    "picked_up_by_id" UUID,
    "picked_up_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "freight_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "freight_bookings_order_id_key" ON "freight_bookings"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "freight_bookings_note_id_key" ON "freight_bookings"("note_id");

-- CreateIndex
CREATE INDEX "freight_bookings_status_idx" ON "freight_bookings"("status");

-- CreateIndex
CREATE INDEX "freight_bookings_carrier_id_idx" ON "freight_bookings"("carrier_id");

-- AddForeignKey
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_carrier_id_fkey" FOREIGN KEY ("carrier_id") REFERENCES "freight_carriers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "notes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_booked_by_id_fkey" FOREIGN KEY ("booked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_picked_up_by_id_fkey" FOREIGN KEY ("picked_up_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma can't express. Keep them when regenerating.
-- ---------------------------------------------------------------------------

-- A booked or picked-up booking has a carrier, a cost of at least 0 and a BOL (SPEC-freight "Booking").
ALTER TABLE "freight_bookings" ADD CONSTRAINT "freight_bookings_booked_check" CHECK (
  ("cost_cents" IS NULL OR "cost_cents" >= 0)
  AND ("status" NOT IN ('BOOKED', 'PICKED_UP')
    OR ("carrier_id" IS NOT NULL AND "cost_cents" IS NOT NULL AND "bol_number" IS NOT NULL))
);

-- backfill:begin
-- Freight orders already in Ready get the booking they would have been given on arriving there.
INSERT INTO "freight_bookings" ("id", "order_id", "currency", "updated_at")
SELECT gen_random_uuid(), o."id", o."currency", CURRENT_TIMESTAMP
FROM "orders" o
JOIN "zones" z ON z."id" = o."zone_id"
WHERE z."shipping_mode" = 'FREIGHT' AND o."status" = 'READY'
ON CONFLICT ("order_id") DO NOTHING;
-- backfill:end
