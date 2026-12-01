-- DropIndex
DROP INDEX "pick_batch_orders_batch_id_slot_key";

-- CreateIndex
CREATE INDEX "pick_batch_orders_batch_id_slot_idx" ON "pick_batch_orders"("batch_id", "slot");

-- ---------------------------------------------------------------------------
-- Hand-written constraint Prisma can't express (SPEC-combined-orders "Schema additions"). Keep it
-- when regenerating. It replaces the (batch_id, slot) unique: a combined order takes one slot (one
-- tote), so its members' rows share it; any other two orders in one slot are refused. Rows marked
-- removed still hold their slot, as they did under the unique, because slots are never renumbered.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "pick_batch_orders_slot_group_check"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "pick_batch_orders" r
    JOIN "orders" mine ON mine."id" = NEW."order_id"
    JOIN "orders" theirs ON theirs."id" = r."order_id"
    WHERE r."batch_id" = NEW."batch_id" AND r."slot" = NEW."slot" AND r."order_id" <> NEW."order_id"
      AND (mine."group_id" IS NULL OR theirs."group_id" IS DISTINCT FROM mine."group_id")
  ) THEN
    RAISE EXCEPTION 'pick_batch_orders_slot_group: slot % of batch % is another order''s',
      NEW."slot", NEW."batch_id"
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'pick_batch_orders_slot_group';
  END IF;
  RETURN NULL;
END
$$;

-- After the statement's rows are all in, so one insert of a whole batch checks every pair.
CREATE CONSTRAINT TRIGGER "pick_batch_orders_slot_group"
  AFTER INSERT OR UPDATE OF "batch_id", "order_id", "slot" ON "pick_batch_orders"
  FOR EACH ROW EXECUTE FUNCTION "pick_batch_orders_slot_group_check"();
