-- SPEC-shipment-plans: the rates.groups job (#343). Only adds: the order's plan state and totals, and
-- the quote log's multi-parcel columns. Existing fetches are one parcel, which the defaults say.

-- CreateEnum
CREATE TYPE "plans_status" AS ENUM ('NONE', 'FETCHING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "cheapest_plan_cents" INTEGER,
ADD COLUMN     "chosen_plan_cents" INTEGER,
ADD COLUMN     "plan_chosen_at" TIMESTAMPTZ(3),
ADD COLUMN     "plan_chosen_by_id" UUID,
ADD COLUMN     "plan_selection_note" TEXT,
ADD COLUMN     "plan_selection_reason" "rate_selection_reason",
ADD COLUMN     "plans_status" "plans_status" NOT NULL DEFAULT 'NONE';

-- AlterTable
ALTER TABLE "rate_fetches" ADD COLUMN     "parcel_count" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "parcels" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "rate_set_key" TEXT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_plan_chosen_by_id_fkey" FOREIGN KEY ("plan_chosen_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written: a fetch quotes at least one parcel.
ALTER TABLE "rate_fetches" ADD CONSTRAINT "rate_fetches_parcel_count_positive" CHECK ("parcel_count" >= 1);
