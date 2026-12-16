"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  OrderAddress,
  OrderShipment,
  OrderShipping,
  PackageShipping,
  RateError,
  ShippingRateView,
  ShipToView,
} from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { formatAddress } from "@/lib/address";
import { useErrorMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { client, orpc } from "@/lib/orpc";
import { PackageSummary } from "./package-summary";
import { usePackagesLabel } from "./use-boxes-label";

// An order's ship-to and its shipments with their rates, read-only (SPEC-carriers "UI"). The order detail
// shows it; `qa` builds its rate choice on the same pieces.

// No badge for UNCHECKED: the card's "no provider checked this address" line says it (issue #318).
const shipToBadge: Record<Exclude<ShipToView["status"], "UNCHECKED">, string> = {
  VERIFIED: "badge-success",
  CORRECTED: "badge-info",
  WARNING: "badge-warning",
  ERROR: "badge-error",
  INCOMPLETE: "badge-error",
};

/** The Shipping section. `canRefresh`: the viewer has `order.qa` (the API checks it again). */
export function OrderShippingPanel({
  orderId,
  canRefresh,
}: {
  orderId: string;
  canRefresh: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const shipping = useQuery(orpc.carriers.orderShipping.queryOptions({ input: { orderId } }));
  const settle = {
    onError: (error: Error) => toast.error(errorMessage(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.carriers.orderShipping.key() }),
  };
  const refresh = useMutation({
    mutationFn: () => client.carriers.refreshRates({ orderId }),
    onSuccess: () => toast.success(t("orderShipping.refreshing")),
    ...settle,
  });
  const keepOriginal = useMutation({
    mutationFn: () => client.carriers.keepOriginalAddress({ orderId }),
    onSuccess: () => toast.success(t("orderShipping.usingOriginal")),
    ...settle,
  });
  const recheck = useMutation({
    mutationFn: () => client.carriers.recheckAddress({ orderId }),
    onSuccess: () => toast.success(t("orderShipping.rechecking")),
    ...settle,
  });
  const busy = refresh.isPending || keepOriginal.isPending || recheck.isPending;

  return (
    <section aria-labelledby="shipping-heading" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="shipping-heading" className="text-xl font-bold">
          {t("orderShipping.title")}
        </h2>
        {canRefresh && shipping.data?.refreshable && (
          <Button
            className="btn-outline btn-primary"
            isPending={refresh.isPending}
            isDisabled={busy}
            onPress={() => refresh.mutate()}
          >
            {t("orderShipping.refresh")}
          </Button>
        )}
      </div>
      {shipping.isPending ? (
        <p>{t("common.loading")}</p>
      ) : shipping.error ? (
        <p role="alert" className="alert alert-error">
          {errorMessage(shipping.error)}
        </p>
      ) : (
        <div className="space-y-3">
          <ShipTo
            shipTo={shipping.data.shipTo}
            actions={
              canRefresh &&
              shipping.data.refreshable &&
              shipping.data.shipTo.address && (
                <>
                  {shipping.data.shipTo.status === "CORRECTED" && (
                    <Button
                      className="btn-sm btn-outline"
                      isPending={keepOriginal.isPending}
                      isDisabled={busy}
                      onPress={() => keepOriginal.mutate()}
                    >
                      {t("orderShipping.useOriginal")}
                    </Button>
                  )}
                  <Button
                    className="btn-sm btn-ghost"
                    isPending={recheck.isPending}
                    isDisabled={busy}
                    onPress={() => recheck.mutate()}
                  >
                    {t("orderShipping.recheck")}
                  </Button>
                </>
              )
            }
          />
          <Shipments shipping={shipping.data} />
        </div>
      )}
    </section>
  );
}

const addressFields = [
  "name",
  "company",
  "address1",
  "address2",
  "city",
  "state",
  "postalCode",
  "country",
] as const satisfies readonly (keyof OrderAddress)[];

/** The fields a correction changed, in address order. */
function changedFields(from: OrderAddress, to: OrderAddress) {
  return addressFields.filter((field) => (from[field] ?? "") !== (to[field] ?? ""));
}

/**
 * The address rates use and its check. A correction shows the original beside it, naming what
 * changed. `actions`: QA's address buttons, when the viewer may use them.
 */
export function ShipTo({ shipTo, actions }: { shipTo: ShipToView; actions?: ReactNode }) {
  const t = useTranslations();
  const list = useFormatter();
  const fieldName = (field: string) =>
    t.has(`orderShipping.fields.${field}` as never)
      ? t(`orderShipping.fields.${field}` as never)
      : field;
  const fetched = shipTo.address !== null || shipTo.status === "INCOMPLETE";
  const corrected =
    shipTo.status === "CORRECTED" && shipTo.address && shipTo.original ? shipTo.original : null;
  return (
    <div className="space-y-2 rounded-box bg-base-100 p-4 shadow-sm" data-testid="ship-to">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm opacity-70">{t("orderShipping.shipTo")}</span>
        {fetched && shipTo.status !== "UNCHECKED" && (
          <span className={`badge ${shipToBadge[shipTo.status]}`}>
            {t(`orderShipping.shipToStatus.${shipTo.status}`)}
          </span>
        )}
        {actions && <span className="ms-auto flex flex-wrap gap-2">{actions}</span>}
      </div>
      {shipTo.status === "INCOMPLETE" ? (
        <p className="text-error">
          {t("orderShipping.incomplete", {
            fields: list.list(shipTo.messages.map(fieldName)),
          })}
        </p>
      ) : shipTo.address && corrected ? (
        <>
          <dl className="grid gap-2 md:grid-cols-2">
            <div data-testid="ship-to-original">
              <dt className="text-sm opacity-70">{t("orderShipping.original")}</dt>
              <dd>{formatAddress(corrected)}</dd>
            </div>
            <div data-testid="ship-to-corrected">
              <dt className="text-sm opacity-70">{t("orderShipping.correctedTo")}</dt>
              <dd>{formatAddress(shipTo.address)}</dd>
            </div>
          </dl>
          <p className="text-sm">
            {t("orderShipping.changed", {
              fields: list.list(changedFields(corrected, shipTo.address).map(fieldName)),
            })}
          </p>
        </>
      ) : shipTo.address ? (
        <p>{formatAddress(shipTo.address)}</p>
      ) : shipTo.original ? (
        <>
          <p>{formatAddress(shipTo.original)}</p>
          <p className="text-sm opacity-70" aria-live="polite">
            {t("orderShipping.checking")}
          </p>
        </>
      ) : (
        <p className="text-sm opacity-70">{t("orderShipping.notResolved")}</p>
      )}
      {shipTo.address && shipTo.status === "UNCHECKED" && (
        <p className="text-sm opacity-70">{t("orderShipping.unchecked")}</p>
      )}
      {shipTo.status === "ERROR" && (
        <p className="alert alert-warning">{t("orderShipping.undeliverable")}</p>
      )}
      {shipTo.status !== "INCOMPLETE" && shipTo.messages.length > 0 && (
        <ul className="list-inside list-disc text-sm" data-testid="ship-to-messages">
          {shipTo.messages.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function useRateErrorText() {
  const t = useTranslations();
  return (error: RateError) => {
    // Keys like errors.shipping.customsIncomplete name things ({products}); without their params
    // next-intl can't format them and shows the raw key.
    const reason = t.has(error.messageKey as never)
      ? t(error.messageKey as never, error.params as never)
      : t("errors.internal");
    return error.provider
      ? t("orderShipping.providerError", {
          provider: t(`settings.shipping.names.${error.provider}`),
          reason,
        })
      : reason;
  };
}

/** How the packages ship: a card per label, with the number of labels and what they cost. */
export function Shipments({
  shipping: { shipments, packages },
}: {
  shipping: Pick<OrderShipping, "shipments" | "packages">;
}) {
  const t = useTranslations();
  const format = useFormatter();
  if (shipments.length === 0) return null;
  const prices = shipments.map(shipmentPrice);
  const currency = prices[0]?.currency;
  const known = prices.every((price) => price !== null && price.currency === currency);
  const total = prices.reduce((sum, price) => sum + (price?.amountCents ?? 0), 0);
  const bought = shipments.every((s) => s.label);
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 pt-2">
        <h3 className="text-lg font-semibold">{t("shipments.title")}</h3>
        <p className="text-sm tabular-nums opacity-70" data-testid="shipments-summary">
          {[
            t(bought ? "shipments.labelCount" : "shipments.shipmentCount", {
              count: shipments.length,
            }),
            ...(known ? [t("shipments.total", { amount: money(format, total, currency) })] : []),
          ].join(" · ")}
        </p>
      </div>
      {shipments.map((shipment) => (
        <ShipmentCard
          key={shipment.key}
          shipment={shipment}
          packages={packages.filter((p) => shipment.packageNumbers.includes(p.number))}
        />
      ))}
    </>
  );
}

const chosenRate = (shipment: OrderShipment) => shipment.rates.find((rate) => rate.selected);

/** What the label cost, or what the selected rate would. */
function shipmentPrice(shipment: OrderShipment): { amountCents: number; currency: string } | null {
  return shipment.label ? shipment.label.price : (chosenRate(shipment) ?? null);
}

/**
 * Packages that ship on one label: the service bought or selected, then each package with its
 * tracking number. Every quote sits behind a "Show all N quotes" toggle (issue #318); with nothing
 * bought or selected the full table shows. Once the label is bought its quotes' expiry, errors and
 * status say nothing any more, so they go (issue #357).
 */
export function ShipmentCard({
  shipment,
  packages,
}: {
  shipment: OrderShipment;
  /** The shipment's packages, by number. */
  packages: PackageShipping[];
}) {
  const t = useTranslations();
  const format = useFormatter();
  const errorText = useRateErrorText();
  const name = usePackagesLabel();
  const quotesId = useId();
  const [expanded, setExpanded] = useState(false);
  const { label, rates, packageNumbers } = shipment;
  const named = { count: packageNumbers.length, numbers: packageNumbers.join(" + ") };
  const together = packageNumbers.length > 1;
  const chosen = chosenRate(shipment);
  const service = label ?? chosen;
  const price = shipmentPrice(shipment);
  // The label's own service, and the quote it was bought from for the days in transit.
  const delivery = chosen && (chosen.deliveryDays !== null || chosen.estimatedDeliveryAt);

  return (
    <div className="space-y-3 rounded-box bg-base-100 p-4 shadow-sm" data-testid="shipment">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h4 className="font-semibold">{name(packageNumbers)}</h4>
        {together && (
          <span className="badge badge-info badge-outline">
            {t("shipments.oneLabel", { count: packageNumbers.length })}
          </span>
        )}
        {label ? (
          <span className={`badge ${labelBadge[label.status]}`}>
            {t(`shipments.labelStatus.${label.status}`)}
          </span>
        ) : (
          <span className="text-sm opacity-70" aria-live="polite">
            {t(`orderShipping.ratesStatus.${shipment.ratesStatus}`)}
            {shipment.ratesStatus !== "FETCHING" && <Fetched at={shipment.ratesFetchedAt} />}
          </span>
        )}
        {price && (
          <span className="ms-auto text-lg font-semibold tabular-nums" data-testid="shipment-price">
            {money(format, price.amountCents, price.currency)}
          </span>
        )}
      </div>
      {!label && shipment.ratesStatus === "STALE" && (
        <p className="alert alert-warning">{t("orderShipping.stale")}</p>
      )}
      {!label && shipment.rateErrors.length > 0 && (
        <ul className="space-y-1" data-testid="rate-errors">
          {shipment.rateErrors.map((error) => (
            <li key={`${error.provider}-${error.messageKey}`} className="alert alert-warning">
              {errorText(error)}
            </li>
          ))}
        </ul>
      )}
      {!label &&
        rates.length === 0 &&
        (shipment.ratesStatus === "READY" || shipment.ratesStatus === "FAILED") && (
          <p className="text-sm opacity-70">{t("orderShipping.noRates")}</p>
        )}
      {service && (
        <section aria-label={t("shipments.chosen", named)} data-testid="chosen-rate">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">
              {label ? label.serviceName : chosen && <ServiceName rate={chosen} />}
            </span>
            {chosen && delivery && (
              <span>
                · <Delivery rate={chosen} />
              </span>
            )}
            {!label && chosen?.expired && (
              <span className="badge badge-warning">{t("orderShipping.expired")}</span>
            )}
          </p>
          <p className="text-sm opacity-70">
            {t("shipments.via", {
              provider: t(`settings.shipping.names.${service.provider}`),
              carrier: service.carrierName,
            })}
          </p>
        </section>
      )}
      <ul className={together ? "grid gap-2 md:grid-cols-2" : undefined}>
        {packages.map((pkg) => {
          const tracking = label?.boxes.find((b) => b.number === pkg.number)?.trackingNumber;
          return (
            <li
              key={pkg.id}
              className={together ? "rounded-box border border-base-300 p-3" : undefined}
              data-testid="shipment-package"
            >
              {together && <p className="font-semibold">{name([pkg.number])}</p>}
              <PackageSummary pkg={pkg} className="text-sm" />
              {tracking && (
                <p className="text-sm opacity-70">{t("order.tracking", { number: tracking })}</p>
              )}
            </li>
          );
        })}
      </ul>
      {shipment.selectionReason && (
        <p className="text-sm" data-testid="order-rate-reason">
          {t("orderShipping.reason", {
            reason:
              shipment.selectionReason === "OTHER" && shipment.selectionNote
                ? shipment.selectionNote
                : t(`orderShipping.reasons.${shipment.selectionReason}`),
          })}
        </p>
      )}
      {service && rates.length > 0 && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-expanded={expanded}
          aria-controls={quotesId}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded
            ? t("orderShipping.hideQuotes")
            : t("orderShipping.showQuotes", { count: rates.length })}
        </button>
      )}
      {rates.length > 0 && (!service || expanded) && (
        <div id={quotesId} className="space-y-3">
          {label && shipment.ratesFetchedAt && (
            <p className="text-sm opacity-70">
              {t("orderShipping.ratesStatus.READY")}
              <Fetched at={shipment.ratesFetchedAt} />
            </p>
          )}
          <RatesTable rates={rates} label={t("shipments.rates", named)} bought={label !== null} />
          {together && <Separately packages={packages} />}
        </div>
      )}
    </div>
  );
}

const labelBadge: Record<NonNullable<OrderShipment["label"]>["status"], string> = {
  PURCHASING: "badge-ghost",
  ACTIVE: "badge-success",
  VOID_REQUESTED: "badge-warning",
  VOID_REJECTED: "badge-warning",
};

function Fetched({ at }: { at: Date | null }) {
  const t = useTranslations();
  const format = useFormatter();
  if (!at) return null;
  const time = format.dateTime(at, { dateStyle: "short", timeStyle: "short" });
  return ` · ${t("orderShipping.fetchedAt", { time })}`;
}

/** What one label per package would cost, at each one's cheapest; nothing if one has no quote. */
function Separately({ packages }: { packages: PackageShipping[] }) {
  const t = useTranslations();
  const format = useFormatter();
  const name = usePackagesLabel();
  const quotes = packages.flatMap((pkg) => {
    const rate = pkg.rates.find((r) => r.cheapest);
    return rate ? [{ pkg, rate }] : [];
  });
  const currency = quotes[0]?.rate.currency;
  if (quotes.length < packages.length || quotes.some((q) => q.rate.currency !== currency)) {
    return null;
  }
  const total = quotes.reduce((sum, { rate }) => sum + rate.amountCents, 0);
  return (
    <div className="rounded-box bg-base-200 p-3 text-sm" data-testid="separately">
      <p className="flex justify-between gap-4 font-semibold">
        <span>{t("shipments.separately")}</span>
        <span className="tabular-nums">{money(format, total, currency)}</span>
      </p>
      <ul>
        {quotes.map(({ pkg, rate }) => (
          <li key={pkg.id} className="flex justify-between gap-4 opacity-70">
            <span>
              {name([pkg.number])} · {rate.serviceName}
            </span>
            <span className="tabular-nums">{money(format, rate.amountCents, rate.currency)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Every quote, cheapest first. `bought`: no Expires column. */
function RatesTable({
  rates,
  label,
  bought,
}: {
  rates: ShippingRateView[];
  label: string;
  bought: boolean;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const dateTime = (at: Date) => format.dateTime(at, { dateStyle: "short", timeStyle: "short" });
  return (
    <div className="overflow-x-auto">
      <table className="table" aria-label={label}>
        <thead>
          <tr>
            <th>{t("orderShipping.columns.provider")}</th>
            <th>{t("orderShipping.columns.carrier")}</th>
            <th>{t("orderShipping.columns.service")}</th>
            <th className="text-end">{t("orderShipping.columns.price")}</th>
            <th>{t("orderShipping.columns.delivery")}</th>
            {!bought && (
              <th className="hidden md:table-cell">{t("orderShipping.columns.expires")}</th>
            )}
          </tr>
        </thead>
        <tbody>
          {rates.map((rate) => (
            <tr key={rate.id} className={rate.selected ? "bg-success/15 font-medium" : undefined}>
              <td>{t(`settings.shipping.names.${rate.provider}`)}</td>
              <td>{rate.carrierName}</td>
              <td>
                {rate.selected && (
                  <>
                    <span aria-hidden="true" className="me-1 font-bold text-success">
                      ✓
                    </span>
                    <span className="sr-only">{t("orderShipping.selected")}: </span>
                  </>
                )}
                <ServiceName rate={rate} />
              </td>
              <td className="text-end tabular-nums">
                {money(format, rate.amountCents, rate.currency)}
              </td>
              <td>
                <Delivery rate={rate} />
              </td>
              {!bought && (
                <td className="hidden md:table-cell">
                  {rate.expired ? (
                    <span className="badge badge-warning">{t("orderShipping.expired")}</span>
                  ) : rate.expiresAt ? (
                    dateTime(rate.expiresAt)
                  ) : (
                    "—"
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A rate's service name with its Quote only and Guaranteed badges. */
function ServiceName({ rate }: { rate: ShippingRateView }) {
  const t = useTranslations();
  return (
    <>
      {rate.serviceName}
      {rate.quoteOnly && (
        <span className="badge badge-outline ms-2">{t("orderShipping.quoteOnly")}</span>
      )}
      {rate.guaranteed && (
        <span className="badge badge-ghost ms-2">{t("orderShipping.guaranteed")}</span>
      )}
    </>
  );
}

/** Days in transit, else the estimated date, else a dash. */
function Delivery({ rate }: { rate: ShippingRateView }) {
  const t = useTranslations();
  const format = useFormatter();
  if (rate.deliveryDays !== null)
    return t("orderShipping.deliveryDays", { count: rate.deliveryDays });
  if (rate.estimatedDeliveryAt)
    return format.dateTime(rate.estimatedDeliveryAt, { dateStyle: "medium" });
  return "—";
}
