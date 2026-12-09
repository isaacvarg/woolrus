-- SPEC-shipment-plans: contract step (#347), release 2. Drops the old per-package rate and label
-- columns once release 1 has written both forms in production for a few days. Deploy with web and
-- worker stopped, after a manual pg_dump (docs/runbook-backup-restore.md): this can only be undone
-- by restoring a backup.
--
-- Prisma sends the whole file as one multi-statement query, which Postgres runs as one transaction:
-- if the check below raises, the backfill is rolled back too and nothing is dropped.

-- ---------------------------------------------------------------------------
-- Last backfill, then abort before dropping if anything is missing or out of step
-- (SPEC-shipment-plans "Rollout": "Abort before dropping").
-- ---------------------------------------------------------------------------

SELECT "shipment_plans_backfill"();

DO $$
DECLARE
  rates_without_set INTEGER;
  labels_without_link INTEGER;
  links_out_of_step INTEGER;
BEGIN
  -- A rate with no rate set, or in a set that doesn't hold its package.
  SELECT count(*) INTO rates_without_set FROM "shipping_rates" r
    WHERE r."rate_set_id" IS NULL
       OR NOT EXISTS (SELECT 1 FROM "rate_set_packages" rsp
                       WHERE rsp."rate_set_id" = r."rate_set_id" AND rsp."package_id" = r."package_id");

  -- A package label with no order, or no link row for its package.
  SELECT count(*) INTO labels_without_link FROM "shipping_labels" l
    WHERE l."package_id" IS NOT NULL
      AND (l."order_id" IS NULL
           OR NOT EXISTS (SELECT 1 FROM "shipping_label_packages" lp
                           WHERE lp."label_id" = l."id" AND lp."package_id" = l."package_id"));

  -- The package label's own link row disagrees with the old columns.
  SELECT count(*) INTO links_out_of_step FROM "shipping_labels" l
    JOIN "shipping_label_packages" lp ON lp."label_id" = l."id" AND lp."package_id" = l."package_id"
    WHERE lp."tracking_number" IS DISTINCT FROM l."tracking_number"
       OR lp."woo_tracking_id" IS DISTINCT FROM l."woo_tracking_id";

  IF rates_without_set > 0 OR labels_without_link > 0 OR links_out_of_step > 0 THEN
    RAISE EXCEPTION 'shipment_plans_contract: % rate(s) without a rate set, % package label(s) without a link row, % link row(s) out of step with the old columns; nothing dropped',
      rates_without_set, labels_without_link, links_out_of_step
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- The double writes and the backfill go with the old columns. `label_status_live` and the live
-- triggers stay.
-- ---------------------------------------------------------------------------

DROP TRIGGER "shipment_plans_expand_rate_set" ON "shipping_rates";
DROP TRIGGER "shipment_plans_expand_label_order" ON "shipping_labels";
DROP TRIGGER "shipment_plans_expand_label_link_insert" ON "shipping_labels";
DROP TRIGGER "shipment_plans_expand_label_link_update" ON "shipping_labels";
DROP TRIGGER "shipment_plans_expand_package_order" ON "packages";
DROP FUNCTION "shipment_plans_expand_rate_set"();
DROP FUNCTION "shipment_plans_expand_label_order"();
DROP FUNCTION "shipment_plans_expand_label_link"();
DROP FUNCTION "shipment_plans_expand_package_order"();
DROP FUNCTION "shipment_plans_backfill"();

-- The init migration's per-package forms, replaced by shipping_rates_one_selected_per_set and
-- shipping_label_packages_one_live_per_package (expand migration), and the owner check below.
DROP INDEX "shipping_rates_one_selected_per_package";
DROP INDEX "shipping_labels_one_live_per_package";
ALTER TABLE "shipping_labels" DROP CONSTRAINT "shipping_labels_one_owner";
ALTER TABLE "shipping_labels" DROP CONSTRAINT "shipping_labels_order_or_return";

-- ---------------------------------------------------------------------------
-- Generated
-- ---------------------------------------------------------------------------

-- DropForeignKey
ALTER TABLE "shipping_labels" DROP CONSTRAINT "shipping_labels_package_id_fkey";

-- DropForeignKey
ALTER TABLE "shipping_rates" DROP CONSTRAINT "shipping_rates_package_id_fkey";

-- DropIndex
DROP INDEX "shipping_labels_package_id_idx";

-- DropIndex
DROP INDEX "shipping_rates_package_id_idx";

-- AlterTable
ALTER TABLE "shipping_labels" DROP COLUMN "package_id",
DROP COLUMN "woo_tracking_id";

-- AlterTable
ALTER TABLE "shipping_rates" DROP COLUMN "package_id",
ALTER COLUMN "rate_set_id" SET NOT NULL;

-- ---------------------------------------------------------------------------
-- Hand-written (SPEC-shipment-plans "Model and constraints"). Keep these when regenerating.
-- ---------------------------------------------------------------------------

-- A label ships for exactly one owner: an order (its packages are its links) or a return.
ALTER TABLE "shipping_labels" ADD CONSTRAINT "shipping_labels_one_owner"
  CHECK (num_nonnulls("order_id", "return_id") = 1);
