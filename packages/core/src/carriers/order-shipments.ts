import type { OrderShipment, ShippingRateView } from "@woolrus/contracts";
import { RateError } from "@woolrus/contracts";
import type { Prisma, RatesStatus } from "@woolrus/db";
import { z } from "zod";
import type { ProviderId } from "../adapters/shipping/provider";
import { boxesOf, labelNames, labelNamesSelect, labelPrice } from "../shipping/label-links";
import { cheapestPurchasable, compareRates } from "./compare";
import { rateSetKey } from "./rate-sets";

// How an order's boxes ship, for its Shipping tab (issue #357): one shipment per live label, then
// the selected grouping of the boxes without one, then every box left on its own.

export const storedErrors = z.array(RateError).catch([]);

export const rateViewInclude = {
  carrier: { select: { name: true, label: true } },
  service: { select: { label: true } },
} as const satisfies Prisma.ShippingRateInclude;

type RateRow = Prisma.ShippingRateGetPayload<{ include: typeof rateViewInclude }>;

export const shipmentLabelSelect = {
  id: true,
  status: true,
  provider: true,
  quotedAmountCents: true,
  costCents: true,
  currency: true,
  selectionReason: true,
  selectionNote: true,
  ...labelNamesSelect,
  packages: {
    select: {
      packageId: true,
      trackingNumber: true,
      package: { select: { number: true } },
    },
  },
} as const satisfies Prisma.ShippingLabelSelect;

type LabelRow = Prisma.ShippingLabelGetPayload<{ select: typeof shipmentLabelSelect }>;

export type ShipmentPackage = {
  id: string;
  number: number;
  ratesStatus: RatesStatus;
  ratesFetchedAt: Date | null;
  rateErrors: Prisma.JsonValue;
  /** The box's own quotes. */
  rates: RateRow[];
  /** The live label covering it. */
  label: LabelRow | null;
};

/** A set of 2+ boxes quoted as one shipment. */
export type ShipmentGroup = {
  generation: number;
  ratesStatus: RatesStatus;
  fetchedAt: Date | null;
  rateErrors: Prisma.JsonValue;
  packageIds: string[];
  rates: RateRow[];
};

/** Rates cheapest first, as the rate tables show them. */
export function toRateViews(
  rates: readonly RateRow[],
  quoteOnly: ReadonlySet<ProviderId>,
  now: Date,
): ShippingRateView[] {
  const cheapest = cheapestPurchasable(rates, quoteOnly);
  return [...rates].sort(compareRates).map((rate) => ({
    id: rate.id,
    provider: rate.provider,
    carrierName: rate.carrier.label ?? rate.carrier.name,
    serviceName: rate.service.label ?? rate.serviceName,
    amountCents: rate.amountCents,
    currency: rate.currency,
    deliveryDays: rate.deliveryDays,
    estimatedDeliveryAt: rate.estimatedDeliveryAt,
    guaranteed: rate.guaranteed,
    expiresAt: rate.expiresAt,
    expired: rate.expiresAt !== null && rate.expiresAt <= now,
    selected: rate.selected,
    quoteOnly: quoteOnly.has(rate.provider),
    cheapest: rate === cheapest,
  }));
}

const sameBoxes = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/** The order's shipments by first box number; every package is in exactly one. */
export function toShipments(
  packages: readonly ShipmentPackage[],
  groups: readonly ShipmentGroup[],
  quoteOnly: ReadonlySet<ProviderId>,
  now: Date,
): OrderShipment[] {
  const left = new Map(packages.map((p) => [p.id, p]));
  const shipments: OrderShipment[] = [];

  const add = (members: ShipmentPackage[], label: LabelRow | null, group?: ShipmentGroup) => {
    const boxes = members.toSorted((a, b) => a.number - b.number);
    const only = boxes.length === 1 ? boxes[0] : undefined;
    // A box changed or fetching again holds for the whole shipment, whatever its group last said.
    const overridden = boxes.find((p) => p.ratesStatus === "FETCHING" || p.ratesStatus === "STALE");
    const rates = only ? only.rates : (group?.rates ?? []);
    const selected = rates.find((r) => r.selected);
    for (const p of boxes) left.delete(p.id);
    shipments.push({
      key: rateSetKey(boxes.map((p) => p.number)),
      packageNumbers: boxes.map((p) => p.number),
      label: label && {
        id: label.id,
        // Callers pass live labels only, so it's one of these four.
        status: label.status as NonNullable<OrderShipment["label"]>["status"],
        provider: label.provider,
        ...labelNames(label),
        price: labelPrice(label),
        boxes: boxesOf(label),
      },
      ratesStatus:
        overridden?.ratesStatus ?? (only ? only.ratesStatus : (group?.ratesStatus ?? "NONE")),
      ratesFetchedAt: (only ? only.ratesFetchedAt : group?.fetchedAt) ?? null,
      rateErrors: storedErrors.parse((only ? only.rateErrors : group?.rateErrors) ?? []),
      rates: toRateViews(rates, quoteOnly, now),
      selectionReason: (label ?? selected)?.selectionReason ?? null,
      selectionNote: (label ?? selected)?.selectionNote ?? null,
    });
  };

  for (const { id, label } of packages) {
    if (!label || !left.has(id)) continue;
    const members = packages.filter((p) => p.label?.id === label.id);
    const ids = members.map((p) => p.id);
    add(
      members,
      label,
      groups.find((g) => sameBoxes(g.packageIds, ids)),
    );
  }
  // The selected groups don't overlap; taking the newest first keeps a leftover one from winning.
  const selected = groups
    .filter((g) => g.rates.some((r) => r.selected))
    .toSorted((a, b) => b.generation - a.generation);
  for (const group of selected) {
    const members = group.packageIds.flatMap((id) => left.get(id) ?? []);
    if (members.length === group.packageIds.length) add(members, null, group);
  }
  for (const pkg of [...left.values()]) add([pkg], null);

  return shipments.toSorted((a, b) => (a.packageNumbers[0] ?? 0) - (b.packageNumbers[0] ?? 0));
}
