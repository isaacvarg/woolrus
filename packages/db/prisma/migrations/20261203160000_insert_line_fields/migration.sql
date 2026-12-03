-- AlterTable: a hand-added insert keeps its own customs value and reason (SPEC-inserts). Rule-added
-- lines leave both null and use their rule's customs value.
ALTER TABLE "order_items" ADD COLUMN     "insert_customs_value_cents" INTEGER,
ADD COLUMN     "insert_reason" TEXT;

-- Hand-written: only an inserted line carries them, and the value is in the rule's range.
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_insert_fields"
  CHECK (("insert_customs_value_cents" IS NULL AND "insert_reason" IS NULL)
         OR "insert_rule_id" IS NOT NULL OR "inserted_by_id" IS NOT NULL);
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_insert_customs_value_range"
  CHECK ("insert_customs_value_cents" IS NULL OR "insert_customs_value_cents" BETWEEN 0 AND 10000);
