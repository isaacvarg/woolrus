-- AlterTable
ALTER TABLE "packages" ADD COLUMN     "placard_applied_at" TIMESTAMPTZ(3),
ADD COLUMN     "placard_applied_by_id" UUID;

-- AddForeignKey
ALTER TABLE "packages" ADD CONSTRAINT "packages_placard_applied_by_id_fkey" FOREIGN KEY ("placard_applied_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
