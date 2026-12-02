-- CreateTable
CREATE TABLE "combine_dismissals" (
    "order_a_id" UUID NOT NULL,
    "order_b_id" UUID NOT NULL,
    "dismissed_by_id" UUID NOT NULL,
    "dismissed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "combine_dismissals_pkey" PRIMARY KEY ("order_a_id","order_b_id")
);

-- CreateIndex
CREATE INDEX "combine_dismissals_order_b_id_idx" ON "combine_dismissals"("order_b_id");

-- AddForeignKey
ALTER TABLE "combine_dismissals" ADD CONSTRAINT "combine_dismissals_order_a_id_fkey" FOREIGN KEY ("order_a_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "combine_dismissals" ADD CONSTRAINT "combine_dismissals_order_b_id_fkey" FOREIGN KEY ("order_b_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "combine_dismissals" ADD CONSTRAINT "combine_dismissals_dismissed_by_id_fkey" FOREIGN KEY ("dismissed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written (SPEC-combined-orders "Schema additions"): a pair is stored once, the lower id first.
-- ---------------------------------------------------------------------------
ALTER TABLE "combine_dismissals" ADD CONSTRAINT "combine_dismissals_ordered_pair"
  CHECK ("order_a_id" < "order_b_id");
