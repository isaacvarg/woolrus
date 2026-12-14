-- Hand-written (SPEC-returns "Return labels"): a return label's rate fetch is logged with source
-- RETURN. It belongs to the return's order (SetNull later, like ORDER) and to no package or Rate
-- Lab run. Replaces the CHECK from 20261103120000_rate_history_quote_log; keep it through any edit.
ALTER TABLE "rate_fetches" DROP CONSTRAINT "rate_fetches_source_ids";
ALTER TABLE "rate_fetches" ADD CONSTRAINT "rate_fetches_source_ids" CHECK (
  ("source" = 'ORDER' AND num_nonnulls("lab_run_id", "lab_address_id", "lab_parcel_id") = 0)
  OR ("source" = 'LAB' AND "order_id" IS NULL AND "package_id" IS NULL AND "lab_run_id" IS NOT NULL)
  OR ("source" = 'RETURN' AND "package_id" IS NULL
      AND num_nonnulls("lab_run_id", "lab_address_id", "lab_parcel_id") = 0)
);
