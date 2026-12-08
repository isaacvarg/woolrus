import type { Db } from "@woolrus/db";

/**
 * Makes `labelId` also cover `packageIds`, after its own first box (SPEC-shipment-plans): one link
 * row each, at positions 2, 3, …, with the given tracking numbers. `live` follows the label.
 */
export async function coverBoxes(
  db: Db,
  labelId: string,
  packageIds: string[],
  trackingNumbers: (string | null)[] = [],
): Promise<void> {
  for (const [i, packageId] of packageIds.entries()) {
    await db.shippingLabelPackage.create({
      data: { labelId, packageId, position: i + 2, trackingNumber: trackingNumbers[i] ?? null },
    });
  }
}
