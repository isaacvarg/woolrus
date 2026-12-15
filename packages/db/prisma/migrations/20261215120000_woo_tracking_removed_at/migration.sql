-- SPEC-shipping A1 "Re-ship and WooCommerce": when a dead label's tracking items left WooCommerce.
ALTER TABLE "shipping_labels" ADD COLUMN "woo_tracking_removed_at" TIMESTAMPTZ(3);
