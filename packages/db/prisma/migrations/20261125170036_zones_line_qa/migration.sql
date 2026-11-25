-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "qa_verified_at" TIMESTAMPTZ(3),
ADD COLUMN     "qa_verified_by_id" UUID,
ADD COLUMN     "qa_verified_quantity" INTEGER NOT NULL DEFAULT 0;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_qa_verified_by_id_fkey" FOREIGN KEY ("qa_verified_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written (SPEC-zones "QA before packing"): QA never confirms more units than were picked.
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_qa_verified_quantity_range"
  CHECK ("qa_verified_quantity" BETWEEN 0 AND "picked_quantity");
