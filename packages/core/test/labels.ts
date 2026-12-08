import type { Db, DbTx, LabelStatus } from "@woolrus/db";

/**
 * A label covering `packageIds` in that order, as a multi-box purchase writes it until the contract
 * migration (SPEC-shipment-plans "Rollout"): the old `packageId` holds the first box (the database
 * still requires an owner there, and its trigger writes the first link row), and the other boxes are
 * link rows only, so a reader that still goes through the old column can't see them.
 */
export async function createLinkedLabel(
  db: Db | DbTx,
  {
    orderId,
    packageIds,
    status = "ACTIVE",
    trackingNumbers = [],
  }: {
    orderId: string;
    packageIds: string[];
    status?: LabelStatus;
    /** Per box, in `packageIds` order; the label's master tracking number is the first. */
    trackingNumbers?: string[];
  },
) {
  const label = await db.shippingLabel.create({
    data: {
      packageId: packageIds[0] ?? null,
      orderId,
      status,
      provider: "SHIPSTATION",
      idempotencyKey: `linked-label-${crypto.randomUUID()}`,
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      currency: "USD",
      trackingNumber: trackingNumbers[0] ?? null,
    },
  });
  for (const [i, packageId] of packageIds.entries()) {
    if (i === 0) continue;
    await db.shippingLabelPackage.create({
      data: {
        labelId: label.id,
        packageId,
        position: i + 1,
        trackingNumber: trackingNumbers[i] ?? null,
      },
    });
  }
  return label;
}
