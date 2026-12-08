import type { Db, DbTx, LabelStatus, Prisma } from "@woolrus/db";

/**
 * A label for `orderId` covering `packageIds` in that order (SPEC-shipment-plans): one link row per
 * box at positions 1, 2, …, with its tracking number. The label's master tracking number is the
 * first box's unless `data` says otherwise. `live` follows the label's status.
 */
export async function createLinkedLabel(
  db: Db | DbTx,
  {
    orderId,
    packageIds,
    status = "ACTIVE",
    trackingNumbers = [],
    data = {},
  }: {
    orderId: string;
    packageIds: string[];
    status?: LabelStatus;
    /** Per box, in `packageIds` order. */
    trackingNumbers?: (string | null)[];
    /** Any other label columns. */
    data?: Partial<Prisma.ShippingLabelUncheckedCreateInput>;
  },
) {
  return db.shippingLabel.create({
    data: {
      provider: "SHIPSTATION",
      idempotencyKey: `linked-label-${crypto.randomUUID()}`,
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      currency: "USD",
      trackingNumber: trackingNumbers[0] ?? null,
      ...data,
      orderId,
      status,
      packages: {
        create: packageIds.map((packageId, i) => ({
          packageId,
          position: i + 1,
          trackingNumber: trackingNumbers[i] ?? null,
        })),
      },
    },
  });
}

/**
 * Makes `labelId` also cover `packageIds`, after its own first box: one link row each, at positions
 * 2, 3, …, with the given tracking numbers. `live` follows the label.
 */
export async function coverBoxes(
  db: Db,
  labelId: string,
  packageIds: string[],
  trackingNumbers: (string | null)[] = [],
): Promise<void> {
  await db.shippingLabelPackage.createMany({
    data: packageIds.map((packageId, i) => ({
      labelId,
      packageId,
      position: i + 2,
      trackingNumber: trackingNumbers[i] ?? null,
    })),
  });
}

/**
 * A one-box label's owner and link row, to spread into `shippingLabel.create`'s data: the box's
 * order, and the box at position 1 with `link`'s tracking number and Woo tracking id.
 */
export async function onBox(
  db: Db | DbTx,
  packageId: string | undefined,
  link: { trackingNumber?: string | null; wooTrackingId?: string | null } = {},
) {
  if (!packageId) throw new Error("onBox: no package");
  const { orderId } = await db.package.findUniqueOrThrow({
    where: { id: packageId },
    select: { orderId: true },
  });
  return { orderId, packages: { create: { packageId, position: 1, ...link } } };
}

/**
 * Gives the box its tracking number on every label covering it, as a purchase records it: on the
 * box's link row, and as the label's master number where the box is first.
 */
export async function setBoxTracking(db: Db | DbTx, packageId: string, trackingNumber: string) {
  await db.shippingLabelPackage.updateMany({ where: { packageId }, data: { trackingNumber } });
  await db.shippingLabel.updateMany({
    where: { packages: { some: { packageId, position: 1 } } },
    data: { trackingNumber },
  });
}

/** The order's labels in box order (by each label's first box). */
export async function labelsByBox(db: Db | DbTx, orderId: string) {
  const labels = await db.shippingLabel.findMany({
    where: { orderId },
    include: { packages: { orderBy: { position: "asc" }, include: { package: true } } },
  });
  const first = (l: (typeof labels)[number]) => l.packages[0]?.package.number ?? 0;
  return labels.sort((a, b) => first(a) - first(b));
}
