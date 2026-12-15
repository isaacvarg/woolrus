-- SPEC-returns: the reserved return tables go live.

-- CreateEnum
CREATE TYPE "return_refund_status" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- AlterEnum
ALTER TYPE "rate_fetch_source" ADD VALUE 'RETURN';

-- AlterEnum: REQUESTED becomes UNANNOUNCED (SPEC-returns decision 9). A rename keeps any row as it is.
ALTER TYPE "return_status" RENAME VALUE 'REQUESTED' TO 'UNANNOUNCED';

-- AlterTable
ALTER TABLE "return_items" ADD COLUMN     "inspected_at" TIMESTAMPTZ(3),
ADD COLUMN     "inspected_by_id" UUID,
ADD COLUMN     "restocked_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "return_requests" ADD COLUMN     "closed_by_id" UUID,
ADD COLUMN     "closed_reason" TEXT,
ADD COLUMN     "prepaid_label" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "prepaid_reason" TEXT,
ADD COLUMN     "received_by_id" UUID,
ALTER COLUMN "status" SET DEFAULT 'APPROVED';

-- CreateTable
CREATE TABLE "return_refunds" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "restock_items" BOOLEAN NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "shipping_cents" INTEGER NOT NULL,
    "lines" JSONB NOT NULL,
    "status" "return_refund_status" NOT NULL DEFAULT 'PENDING',
    "woo_refund_id" INTEGER,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "return_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "return_refunds_woo_refund_id_key" ON "return_refunds"("woo_refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "return_refunds_return_id_seq_key" ON "return_refunds"("return_id", "seq");

-- CreateIndex
CREATE INDEX "return_requests_order_id_created_at_idx" ON "return_requests"("order_id", "created_at");

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_received_by_id_fkey" FOREIGN KEY ("received_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_closed_by_id_fkey" FOREIGN KEY ("closed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_items" ADD CONSTRAINT "return_items_inspected_by_id_fkey" FOREIGN KEY ("inspected_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_refunds" ADD CONSTRAINT "return_refunds_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "return_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_refunds" ADD CONSTRAINT "return_refunds_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written constraints (Prisma can't express them; keep them through any edit).
-- A unit that never came back can't go back on the shelf (SPEC-returns "Receive and inspect").
ALTER TABLE "return_items" ADD CONSTRAINT "return_items_not_received_no_restock"
  CHECK (NOT ("condition" = 'NOT_RECEIVED' AND "restock"));
ALTER TABLE "return_refunds" ADD CONSTRAINT "return_refunds_seq_range" CHECK ("seq" IN (1, 2));
ALTER TABLE "return_refunds" ADD CONSTRAINT "return_refunds_amounts_non_negative"
  CHECK ("amount_cents" >= 0 AND "shipping_cents" >= 0);
