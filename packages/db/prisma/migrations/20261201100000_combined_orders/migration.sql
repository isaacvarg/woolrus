-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "address_key" TEXT,
ADD COLUMN     "group_id" UUID;

-- CreateTable
CREATE TABLE "order_groups" (
    "id" UUID NOT NULL,
    "lead_order_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dissolved_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "order_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "order_groups_lead_order_id_idx" ON "order_groups"("lead_order_id");

-- CreateIndex
CREATE INDEX "orders_group_id_idx" ON "orders"("group_id");

-- CreateIndex
CREATE INDEX "orders_address_key_zone_id_status_idx" ON "orders"("address_key", "zone_id", "status");

-- AddForeignKey
ALTER TABLE "order_groups" ADD CONSTRAINT "order_groups_lead_order_id_fkey" FOREIGN KEY ("lead_order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_groups" ADD CONSTRAINT "order_groups_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Backfill (SPEC-combined-orders "Schema additions"): the address key of every open order. The
-- functions repeat `addressKey` in packages/core/src/combine/address-key.ts step for step, and are
-- dropped afterwards: from now on core sets the key. combine/backfill.test.ts replays this section
-- and checks it gives the same keys as core.
-- ---------------------------------------------------------------------------
-- backfill:begin
CREATE FUNCTION "combine_key_part"("value" TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      ' ' || btrim(regexp_replace(regexp_replace(
        replace(lower(regexp_replace(normalize(coalesce("value", ''), NFKD), '[̀-ͯ]', '', 'g')), '#', ' # '),
        '[!-"$-/:-@[-`{-~]', '', 'g'),
        '[ \t\n\r\f\v]+', ' ', 'g')) || ' ',
      ' apartment(?= )', ' apt', 'g'),
      ' suite(?= )', ' ste', 'g'),
      ' (apt|ste|unit) #(?= )', ' \1', 'g'),
      ' #(?= )', ' apt', 'g'))
$$;

CREATE FUNCTION "combine_key_field"("address" JSONB, "field" TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT "combine_key_part"(CASE WHEN jsonb_typeof("address" -> "field") = 'string' THEN "address" ->> "field" END)
$$;

CREATE FUNCTION "combine_address_key"("address" JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN f.address1 = '' THEN NULL ELSE concat_ws('|', f.name, f.company, f.address1,
      f.address2, f.city, f.state,
      CASE WHEN f.country = 'us' AND f.postal ~ '^[0-9]{5}' THEN left(f.postal, 5) ELSE f.postal END,
      f.country) END
  FROM (SELECT
      "combine_key_field"("address", 'name') AS name,
      "combine_key_field"("address", 'company') AS company,
      "combine_key_field"("address", 'address1') AS address1,
      "combine_key_field"("address", 'address2') AS address2,
      "combine_key_field"("address", 'city') AS city,
      "combine_key_field"("address", 'state') AS state,
      replace("combine_key_field"("address", 'postalCode'), ' ', '') AS postal,
      "combine_key_field"("address", 'country') AS country) f
$$;

UPDATE "orders"
SET "address_key" = "combine_address_key"(
  CASE WHEN jsonb_typeof("ship_to") = 'object' THEN "ship_to" ELSE "shipping_address" END)
WHERE "status" NOT IN ('COMPLETED', 'CANCELLED');

DROP FUNCTION "combine_address_key"(JSONB);
DROP FUNCTION "combine_key_field"(JSONB, TEXT);
DROP FUNCTION "combine_key_part"(TEXT);
-- backfill:end

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma can't express. Keep them when regenerating.
-- ---------------------------------------------------------------------------

-- No order points at a dissolved group (SPEC-combined-orders "Model"). Checked at commit, so a split
-- may clear the last member's group_id and dissolve the group in either order.
CREATE FUNCTION "order_group_live_check"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    IF NEW."group_id" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "order_groups" g WHERE g."id" = NEW."group_id" AND g."dissolved_at" IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'order % is in dissolved group %', NEW."id", NEW."group_id"
        USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_group_live';
    END IF;
  ELSIF NEW."dissolved_at" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "orders" o WHERE o."group_id" = NEW."id"
  ) THEN
    RAISE EXCEPTION 'dissolved group % still has orders', NEW."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_group_live';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER "orders_group_live"
  AFTER INSERT OR UPDATE OF "group_id" ON "orders"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "order_group_live_check"();

CREATE CONSTRAINT TRIGGER "order_groups_dissolved_empty"
  AFTER INSERT OR UPDATE OF "dissolved_at" ON "order_groups"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "order_group_live_check"();
