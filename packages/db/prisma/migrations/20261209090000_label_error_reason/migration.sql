-- A refused label purchase keeps the provider's own reason (e.g. an invalid phone number) for QA to show.
ALTER TABLE "shipping_labels" ADD COLUMN "error_reason" TEXT;
