-- The admin's refund reason, which the `return.refund` job sends to WooCommerce on every try
-- (SPEC-returns "Refund and restock"). No return_refunds rows exist yet, so no default.
ALTER TABLE "return_refunds" ADD COLUMN "reason" TEXT NOT NULL;
