"use client";

import { useQuery } from "@tanstack/react-query";
import type { Invoice, InvoiceAdjustment, OrderAddress } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { orpc } from "@/lib/orpc";
import { Forbidden, useLightTheme } from "../../../../report-shell";
import { PrintError, usePrintPaperwork } from "../print-paperwork";

const OZ_PER_LB = 16;

/**
 * The invoice, laid out like the WooCommerce invoice attached to pallets today: store name, bill-to
 * and ship-to, the order's number, date and payment, the lines, then the totals. With `autoPrint`
 * the print dialog opens once the data is in. With `record` (opened from Pallet paperwork) each
 * print is recorded as the order's invoice print first.
 */
export function InvoiceSheet({
  orderId,
  autoPrint,
  record = false,
}: {
  orderId: string;
  autoPrint: boolean;
  record?: boolean;
}) {
  const t = useTranslations("invoice");
  const invoice = useQuery(orpc.orders.invoice.queryOptions({ input: { id: orderId } }));
  const { print, error } = usePrintPaperwork(record ? { orderId, invoice: true } : null);
  const printed = useRef(false);
  useLightTheme();

  useEffect(() => {
    if (!invoice.data || !autoPrint || printed.current) return;
    printed.current = true;
    void print();
  }, [invoice.data, autoPrint, print]);

  return (
    <>
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <p className="text-sm opacity-70">{t("printHint")}</p>
        <Button className="btn-primary ms-auto" onPress={() => void print()}>
          {t("print")}
        </Button>
      </div>
      {error && <PrintError message={error} />}
      <InvoiceDocument orderId={orderId} />
    </>
  );
}

/** The invoice itself, portrait letter, with no toolbar: the placard page prints it after the placards. */
export function InvoiceDocument({ orderId }: { orderId: string }) {
  const t = useTranslations("invoice");
  const errorMessage = useErrorMessage();
  const invoice = useQuery(orpc.orders.invoice.queryOptions({ input: { id: orderId } }));
  return (
    <>
      {/* Portrait letter, whatever the report pages around it use. */}
      <style>{"@page { size: letter portrait; margin: 0.5in; }"}</style>
      {invoice.error ? (
        <Forbidden message={errorMessage(invoice.error)} />
      ) : invoice.data ? (
        <Sheet invoice={invoice.data} />
      ) : (
        <p>{t("loading")}</p>
      )}
    </>
  );
}

function Sheet({ invoice }: { invoice: Invoice }) {
  const t = useTranslations("invoice");
  const format = useFormatter();
  const cash = (cents: number) => money(format, cents, invoice.currency);

  return (
    <article className="space-y-8 text-sm" data-testid="invoice">
      <header className="grid grid-cols-2 items-baseline gap-4">
        <h1 className="text-3xl font-bold">{t("title")}</h1>
        {invoice.storeName && <p className="font-bold">{invoice.storeName}</p>}
      </header>

      <section className="grid grid-cols-[1fr_1fr_auto] gap-4">
        <div data-testid="invoice-bill-to">
          {invoice.billTo ? <Address address={invoice.billTo} /> : <p>{t("customerRemoved")}</p>}
        </div>
        <div data-testid="invoice-ship-to">
          <p className="font-bold">{t("shipTo")}</p>
          {invoice.shipTo ? (
            <Address address={invoice.shipTo} withEmail={false} />
          ) : (
            <p>{t("customerRemoved")}</p>
          )}
        </div>
        <dl className="grid grid-cols-[auto_auto] content-start gap-x-6 gap-y-1 whitespace-nowrap">
          <dt>{t("orderNumber")}</dt>
          <dd>{invoice.number}</dd>
          <dt>{t("orderDate")}</dt>
          <dd>{format.dateTime(invoice.orderedAt, { dateStyle: "long" })}</dd>
          <dt>{t("paymentMethod")}</dt>
          <dd>{invoice.paymentMethod ?? t("notKnown")}</dd>
        </dl>
      </section>

      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-black text-left text-white">
            <th className="w-3/5 px-2 py-2">{t("product")}</th>
            <th className="px-2 py-2">{t("quantity")}</th>
            <th className="px-2 py-2">{t("price")}</th>
          </tr>
        </thead>
        <tbody>
          {invoice.lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the store may list the same product twice
            <tr key={index} className="border-b border-base-300 align-top">
              <td className="px-2 py-2">
                <p>{line.name}</p>
                {line.sku && <p className="text-xs">{t("sku", { sku: line.sku })}</p>}
                {line.weightOz !== null && (
                  <p className="text-xs">
                    {t("weight", {
                      weight: format.number(line.weightOz / OZ_PER_LB, {
                        maximumFractionDigits: 2,
                      }),
                    })}
                  </p>
                )}
              </td>
              <td className="px-2 py-2">{line.quantity}</td>
              <td className="px-2 py-2">{cash(line.totalCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <table className="ms-auto w-2/5 border-collapse" data-testid="invoice-totals">
        <tbody>
          <TotalRow label={t("subtotal")} value={cash(invoice.subtotalCents)} />
          {invoice.shipping && (
            <TotalRow
              label={t("shipping")}
              value={
                <>
                  {cash(invoice.shipping.totalCents)}{" "}
                  {invoice.shipping.method && (
                    <span className="text-xs">{t("via", { method: invoice.shipping.method })}</span>
                  )}
                </>
              }
            />
          )}
          {invoice.adjustments.map((adjustment, index) => (
            <TotalRow
              // biome-ignore lint/suspicious/noArrayIndexKey: two fees may share a name
              key={index}
              label={<AdjustmentLabel adjustment={adjustment} />}
              value={cash(adjustment.amountCents)}
            />
          ))}
          <TotalRow
            label={t("tax")}
            value={invoice.taxCents === null ? t("notKnown") : cash(invoice.taxCents)}
          />
          <tr className="border-y-2 border-black font-bold">
            <th className="px-1 py-2 text-left">{t("total")}</th>
            <td className="px-1 py-2">{cash(invoice.totalCents)}</td>
          </tr>
        </tbody>
      </table>
    </article>
  );
}

function AdjustmentLabel({ adjustment }: { adjustment: InvoiceAdjustment }) {
  const t = useTranslations("invoice");
  if (adjustment.kind === "fee") return <>{adjustment.name}</>;
  return (
    <>
      {adjustment.codes.length > 0
        ? t("discountCodes", { codes: adjustment.codes.join(", ") })
        : t("discount")}
    </>
  );
}

function TotalRow({ label, value }: { label: React.ReactNode; value: React.ReactNode }) {
  return (
    <tr className="border-t border-base-300 align-top">
      <th className="w-1/2 px-1 py-2 text-left">{label}</th>
      <td className="px-1 py-2">{value}</td>
    </tr>
  );
}

/** An address block, one field per line, as the Woo invoice prints it. */
function Address({ address, withEmail = true }: { address: OrderAddress; withEmail?: boolean }) {
  const cityLine = [address.city, [address.state, address.postalCode].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(", ");
  const rows = [
    address.name,
    address.company,
    address.address1,
    address.address2,
    cityLine,
    withEmail ? address.email : undefined,
    address.phone,
  ].filter(Boolean);
  return (
    <>
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two fields may hold the same text
        <p key={index}>{row}</p>
      ))}
    </>
  );
}
