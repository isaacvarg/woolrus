-- SPEC-combined-orders "Address key and suggestions": the address key no longer follows a carrier's
-- correction of the ship-to. It comes from the ship-to as resolved from Woo before the check
-- (`ship_to_original`), else the Woo shipping address. Recompute it for open orders with the same
-- SQL copy of `addressKey` as 20261201100000_combined_orders (replayed by combine/backfill.test.ts).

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
  CASE WHEN jsonb_typeof("ship_to_original") = 'object' THEN "ship_to_original" ELSE "shipping_address" END)
WHERE "status" NOT IN ('COMPLETED', 'CANCELLED');

DROP FUNCTION "combine_address_key"(JSONB);
DROP FUNCTION "combine_key_field"(JSONB, TEXT);
DROP FUNCTION "combine_key_part"(TEXT);
-- backfill:end
