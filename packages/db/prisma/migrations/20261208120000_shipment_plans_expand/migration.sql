-- SPEC-shipment-plans: expand step (#338). Only adds: no column is dropped, renamed or retyped, so the
-- previous release keeps working while this runs. The contract migration (#347) drops the old columns.

-- AlterTable
ALTER TABLE "shipping_labels" ADD COLUMN     "order_id" UUID;

-- AlterTable
ALTER TABLE "shipping_rates" ADD COLUMN     "rate_set_id" UUID;

-- CreateTable
CREATE TABLE "rate_sets" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "rates_status" "rates_status" NOT NULL DEFAULT 'NONE',
    "rate_errors" JSONB NOT NULL DEFAULT '[]',
    "fetched_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "rate_sets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_set_packages" (
    "rate_set_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,

    CONSTRAINT "rate_set_packages_pkey" PRIMARY KEY ("rate_set_id","package_id")
);

-- CreateTable
CREATE TABLE "shipping_label_packages" (
    "label_id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "tracking_number" TEXT,
    "woo_tracking_id" TEXT,
    "live" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "shipping_label_packages_pkey" PRIMARY KEY ("label_id","package_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rate_sets_order_id_key_key" ON "rate_sets"("order_id", "key");

-- CreateIndex
CREATE INDEX "rate_set_packages_package_id_idx" ON "rate_set_packages"("package_id");

-- CreateIndex
CREATE INDEX "shipping_label_packages_package_id_idx" ON "shipping_label_packages"("package_id");

-- CreateIndex
CREATE INDEX "shipping_label_packages_tracking_number_idx" ON "shipping_label_packages"("tracking_number");

-- CreateIndex
CREATE UNIQUE INDEX "shipping_label_packages_label_id_position_key" ON "shipping_label_packages"("label_id", "position");

-- CreateIndex
CREATE INDEX "shipping_labels_order_id_idx" ON "shipping_labels"("order_id");

-- CreateIndex
CREATE INDEX "shipping_rates_rate_set_id_idx" ON "shipping_rates"("rate_set_id");

-- AddForeignKey
ALTER TABLE "rate_sets" ADD CONSTRAINT "rate_sets_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_set_packages" ADD CONSTRAINT "rate_set_packages_rate_set_id_fkey" FOREIGN KEY ("rate_set_id") REFERENCES "rate_sets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_set_packages" ADD CONSTRAINT "rate_set_packages_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipping_rates" ADD CONSTRAINT "shipping_rates_rate_set_id_fkey" FOREIGN KEY ("rate_set_id") REFERENCES "rate_sets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipping_labels" ADD CONSTRAINT "shipping_labels_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipping_label_packages" ADD CONSTRAINT "shipping_label_packages_label_id_fkey" FOREIGN KEY ("label_id") REFERENCES "shipping_labels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipping_label_packages" ADD CONSTRAINT "shipping_label_packages_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written (SPEC-shipment-plans "Model and constraints"). Keep these when regenerating.
-- The init migration's shipping_labels_one_owner, shipping_labels_one_live_per_package and
-- shipping_rates_one_selected_per_package stay until the contract migration.
-- ---------------------------------------------------------------------------

-- At most one selected rate per rate set.
CREATE UNIQUE INDEX "shipping_rates_one_selected_per_set"
  ON "shipping_rates" ("rate_set_id") WHERE "selected";

-- At most one live label covering a package.
CREATE UNIQUE INDEX "shipping_label_packages_one_live_per_package"
  ON "shipping_label_packages" ("package_id") WHERE "live";

-- A label ships for an order or a return, never both.
ALTER TABLE "shipping_labels" ADD CONSTRAINT "shipping_labels_order_or_return"
  CHECK (num_nonnulls("order_id", "return_id") <= 1);

-- Positions on a label are 1-based.
ALTER TABLE "shipping_label_packages" ADD CONSTRAINT "shipping_label_packages_position_positive"
  CHECK ("position" > 0);

-- Whether a label in this status exists, or may exist, at the carrier (core's liveLabelStatuses).
CREATE FUNCTION "label_status_live"(s "label_status") RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT s IN ('PURCHASING', 'ACTIVE', 'VOID_REQUESTED', 'VOID_REJECTED')
$$;

-- A link's `live` is always its label's: set on insert, and in the statement that changes the
-- label's status (purchase, fail, void request, void, reject, write-off).
CREATE FUNCTION "shipping_label_packages_set_live"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  SELECT "label_status_live"(l."status") INTO NEW."live" FROM "shipping_labels" l WHERE l."id" = NEW."label_id";
  RETURN NEW;
END
$$;
CREATE TRIGGER "shipping_label_packages_set_live"
  BEFORE INSERT OR UPDATE OF "label_id", "live" ON "shipping_label_packages"
  FOR EACH ROW EXECUTE FUNCTION "shipping_label_packages_set_live"();

CREATE FUNCTION "shipping_labels_sync_live"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "shipping_label_packages" SET "live" = "label_status_live"(NEW."status")
    WHERE "label_id" = NEW."id";
  RETURN NULL;
END
$$;
CREATE TRIGGER "shipping_labels_sync_live"
  AFTER UPDATE OF "status" ON "shipping_labels"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "shipping_labels_sync_live"();

-- ---------------------------------------------------------------------------
-- Double writes, until the contract migration drops them with the old columns (SPEC-shipment-plans
-- "Rollout"). Code that still writes only the old form (the previous release during a rollback,
-- seeds, fixtures) gets the new form too: a rate written with only a package joins that package's
-- single-package rate set; a package label gets its order and a link row (position 1) that follows
-- its tracking number and Woo tracking id.
-- ---------------------------------------------------------------------------

CREATE FUNCTION "shipment_plans_expand_rate_set"() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  pkg RECORD;
BEGIN
  SELECT p."id", p."order_id", p."number", p."rates_status", p."rate_errors", p."rates_fetched_at",
         o."rate_generation"
    INTO pkg
    FROM "packages" p JOIN "orders" o ON o."id" = p."order_id"
    WHERE p."id" = NEW."package_id";
  INSERT INTO "rate_sets" ("id", "order_id", "generation", "key", "rates_status", "rate_errors",
                           "fetched_at", "updated_at")
    VALUES (gen_random_uuid(), pkg."order_id", pkg."rate_generation", pkg."number"::text,
            pkg."rates_status", pkg."rate_errors", pkg."rates_fetched_at", now())
    ON CONFLICT ("order_id", "key") DO NOTHING;
  SELECT rs."id" INTO NEW."rate_set_id" FROM "rate_sets" rs
    WHERE rs."order_id" = pkg."order_id" AND rs."key" = pkg."number"::text;
  INSERT INTO "rate_set_packages" ("rate_set_id", "package_id")
    VALUES (NEW."rate_set_id", pkg."id") ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;
CREATE TRIGGER "shipment_plans_expand_rate_set"
  BEFORE INSERT ON "shipping_rates"
  FOR EACH ROW WHEN (NEW."rate_set_id" IS NULL)
  EXECUTE FUNCTION "shipment_plans_expand_rate_set"();

CREATE FUNCTION "shipment_plans_expand_label_order"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  SELECT p."order_id" INTO NEW."order_id" FROM "packages" p WHERE p."id" = NEW."package_id";
  RETURN NEW;
END
$$;
CREATE TRIGGER "shipment_plans_expand_label_order"
  BEFORE INSERT ON "shipping_labels"
  FOR EACH ROW WHEN (NEW."package_id" IS NOT NULL AND NEW."order_id" IS NULL)
  EXECUTE FUNCTION "shipment_plans_expand_label_order"();

CREATE FUNCTION "shipment_plans_expand_label_link"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "shipping_label_packages" ("label_id", "package_id", "position", "tracking_number",
                                           "woo_tracking_id")
      VALUES (NEW."id", NEW."package_id", 1, NEW."tracking_number", NEW."woo_tracking_id")
      ON CONFLICT DO NOTHING;
  ELSE
    -- Only a value that changed is copied, so a link row written directly isn't overwritten.
    UPDATE "shipping_label_packages" lp SET
        "tracking_number" = CASE WHEN OLD."tracking_number" IS DISTINCT FROM NEW."tracking_number"
                                 THEN NEW."tracking_number" ELSE lp."tracking_number" END,
        "woo_tracking_id" = CASE WHEN OLD."woo_tracking_id" IS DISTINCT FROM NEW."woo_tracking_id"
                                 THEN NEW."woo_tracking_id" ELSE lp."woo_tracking_id" END
      WHERE lp."label_id" = NEW."id" AND lp."package_id" = NEW."package_id";
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER "shipment_plans_expand_label_link_insert"
  AFTER INSERT ON "shipping_labels"
  FOR EACH ROW WHEN (NEW."package_id" IS NOT NULL)
  EXECUTE FUNCTION "shipment_plans_expand_label_link"();
CREATE TRIGGER "shipment_plans_expand_label_link_update"
  AFTER UPDATE OF "tracking_number", "woo_tracking_id" ON "shipping_labels"
  FOR EACH ROW WHEN (NEW."package_id" IS NOT NULL AND
    (OLD."tracking_number" IS DISTINCT FROM NEW."tracking_number" OR
     OLD."woo_tracking_id" IS DISTINCT FROM NEW."woo_tracking_id"))
  EXECUTE FUNCTION "shipment_plans_expand_label_link"();

-- A package moved to another order (combining orders) takes its labels' order with it.
CREATE FUNCTION "shipment_plans_expand_package_order"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "shipping_labels" SET "order_id" = NEW."order_id" WHERE "package_id" = NEW."id";
  RETURN NULL;
END
$$;
CREATE TRIGGER "shipment_plans_expand_package_order"
  AFTER UPDATE OF "order_id" ON "packages"
  FOR EACH ROW WHEN (OLD."order_id" IS DISTINCT FROM NEW."order_id")
  EXECUTE FUNCTION "shipment_plans_expand_package_order"();

-- ---------------------------------------------------------------------------
-- Backfill: creates only missing rows, so it can run again (and does, in the contract migration):
-- one rate set per package with rates, and one link row per package label, whatever its status
-- (PURCHASING included, so reconcile finds it after a restart).
-- ---------------------------------------------------------------------------

CREATE FUNCTION "shipment_plans_backfill"() RETURNS void
  LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "rate_sets" ("id", "order_id", "generation", "key", "rates_status", "rate_errors",
                           "fetched_at", "updated_at")
    SELECT gen_random_uuid(), p."order_id", o."rate_generation", p."number"::text, p."rates_status",
           p."rate_errors", p."rates_fetched_at", now()
      FROM "packages" p JOIN "orders" o ON o."id" = p."order_id"
      WHERE EXISTS (SELECT 1 FROM "shipping_rates" r
                     WHERE r."package_id" = p."id" AND r."rate_set_id" IS NULL)
    ON CONFLICT ("order_id", "key") DO NOTHING;

  INSERT INTO "rate_set_packages" ("rate_set_id", "package_id")
    SELECT DISTINCT rs."id", p."id"
      FROM "shipping_rates" r
      JOIN "packages" p ON p."id" = r."package_id"
      JOIN "rate_sets" rs ON rs."order_id" = p."order_id" AND rs."key" = p."number"::text
      WHERE r."rate_set_id" IS NULL
    ON CONFLICT DO NOTHING;

  UPDATE "shipping_rates" r SET "rate_set_id" = rs."id"
    FROM "packages" p, "rate_sets" rs
    WHERE r."rate_set_id" IS NULL AND p."id" = r."package_id"
      AND rs."order_id" = p."order_id" AND rs."key" = p."number"::text;

  UPDATE "shipping_labels" l SET "order_id" = p."order_id"
    FROM "packages" p
    WHERE l."order_id" IS NULL AND l."package_id" = p."id";

  INSERT INTO "shipping_label_packages" ("label_id", "package_id", "position", "tracking_number",
                                         "woo_tracking_id")
    SELECT l."id", l."package_id", 1, l."tracking_number", l."woo_tracking_id"
      FROM "shipping_labels" l
      WHERE l."package_id" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "shipping_label_packages" lp WHERE lp."label_id" = l."id");
END
$$;

SELECT "shipment_plans_backfill"();
