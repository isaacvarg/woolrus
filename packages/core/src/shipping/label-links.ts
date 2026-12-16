import type { Prisma } from "@woolrus/db";

// Shipping reads a label's boxes through its link rows (SPEC-shipment-plans "Shipping"): a label
// belongs to `orderId` and covers one or more packages, each with its own tracking number.

/** A label's boxes in label order (position 1 first). */
export const labelBoxes = {
  packages: {
    orderBy: { position: "asc" },
    select: {
      packageId: true,
      position: true,
      trackingNumber: true,
      wooTrackingId: true,
      package: { select: { number: true } },
    },
  },
} as const satisfies Prisma.ShippingLabelSelect;

/** What names a label's carrier and service to people. */
export const labelNamesSelect = {
  carrierCode: true,
  serviceCode: true,
  carrier: { select: { name: true, label: true } },
  service: { select: { name: true, label: true } },
} as const satisfies Prisma.ShippingLabelSelect;

/** A label's carrier and service by our labels, else the provider's names, else their codes. */
export function labelNames(
  label: Prisma.ShippingLabelGetPayload<{ select: typeof labelNamesSelect }>,
): { carrierName: string; serviceName: string } {
  return {
    carrierName: label.carrier?.label ?? label.carrier?.name ?? label.carrierCode,
    serviceName: label.service?.label ?? label.service?.name ?? label.serviceCode,
  };
}

/** A label's price: its selected rate's quote, else what the provider billed. */
export function labelPrice(label: {
  quotedAmountCents: number | null;
  costCents: number | null;
  currency: string;
}): { amountCents: number; currency: string } | null {
  const amountCents = label.quotedAmountCents ?? label.costCents;
  return amountCents === null ? null : { amountCents, currency: label.currency };
}

type WithBoxes = { packages: { package: { number: number } }[] };

/** The lowest package number a label covers, which labels sort by; 0 for a label with none. */
export function firstBox(label: WithBoxes): number {
  const numbers = label.packages.map((p) => p.package.number);
  return numbers.length > 0 ? Math.min(...numbers) : 0;
}

/** Labels sorted by their first package number, then oldest first. */
export function byFirstBox<T extends WithBoxes & { createdAt: Date }>(labels: T[]): T[] {
  return labels.toSorted(
    (a, b) => firstBox(a) - firstBox(b) || a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

/** Labels of `orderId` that cover at least one package still kept (not discarded). */
export const keptLabelsOf = (orderId: string | Prisma.UuidFilter) =>
  ({
    orderId,
    packages: { some: { package: { discardedAt: null } } },
  }) satisfies Prisma.ShippingLabelWhereInput;

/** A label's boxes in package order, each with its own tracking number ("Boxes 1+2"). */
export function boxesOf(label: {
  packages: { trackingNumber: string | null; package: { number: number } }[];
}): { number: number; trackingNumber: string | null }[] {
  return label.packages
    .map((p) => ({ number: p.package.number, trackingNumber: p.trackingNumber }))
    .sort((a, b) => a.number - b.number);
}
