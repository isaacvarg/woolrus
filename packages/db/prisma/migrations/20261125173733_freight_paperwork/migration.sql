-- AlterTable
ALTER TABLE "packages" ADD COLUMN     "placard_printed_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "freight_paperwork" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "invoice_printed_at" TIMESTAMPTZ(3),
    "printed_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "freight_paperwork_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "freight_paperwork_order_id_key" ON "freight_paperwork"("order_id");

-- AddForeignKey
ALTER TABLE "freight_paperwork" ADD CONSTRAINT "freight_paperwork_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "freight_paperwork" ADD CONSTRAINT "freight_paperwork_printed_by_id_fkey" FOREIGN KEY ("printed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
