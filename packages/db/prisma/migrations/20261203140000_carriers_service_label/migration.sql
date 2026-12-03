-- Carrier services get a label set in Settings → Shipping, shown in place of the provider's
-- service name (#285), as carrier accounts already have.

-- AlterTable
ALTER TABLE "carrier_services" ADD COLUMN "label" TEXT;
