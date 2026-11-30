"use client";

import { useQuery } from "@tanstack/react-query";
import type { PaperworkPallet, Placards } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { Forbidden, useLightTheme } from "../../../../report-shell";
import { InvoiceDocument } from "../invoice/invoice-sheet";
import { PrintError, usePrintPaperwork } from "../print-paperwork";

const OZ_PER_LB = 16;

// Placards print on their own named landscape page; the invoice after them keeps the portrait
// default. The report layout's narrow column is for portrait reports, so it widens to a landscape
// page here (10.2 in is letter less the margins).
const placardPageStyle = `
@page placard { size: letter landscape; margin: 0.4in; }
.placard { page: placard; break-after: page; }
main:has(.placard) { max-width: 10.2in; }
@media print { main:has(.placard) { max-width: none; } }
`;
// Placards alone: the whole job is landscape, for browsers without named pages too.
const placardsOnlyStyle = "@page { size: letter landscape; margin: 0.4in; }";

/**
 * One landscape page per pallet: the order number in very large type, the customer, the ship-to
 * city and state, "Pallet n of N", the pallet's size and weight, and the order's QR. Printing
 * records the placards (and, with `withInvoice`, the invoice) as printed.
 */
export function PlacardSheet({
  orderId,
  autoPrint,
  withInvoice,
}: {
  orderId: string;
  autoPrint: boolean;
  withInvoice: boolean;
}) {
  const t = useTranslations("placards");
  const errorMessage = useErrorMessage();
  const placards = useQuery(orpc.freightPaperwork.placards.queryOptions({ input: { orderId } }));
  // The same query the invoice below reads, so the print waits for it too.
  const invoice = useQuery({
    ...orpc.orders.invoice.queryOptions({ input: { id: orderId } }),
    enabled: withInvoice,
  });
  const pallets = placards.data?.pallets ?? [];
  const { print, error } = usePrintPaperwork(
    placards.data ? { orderId, placards: pallets.map((p) => p.id), invoice: withInvoice } : null,
  );
  const ready = !!placards.data && pallets.length > 0 && (!withInvoice || !!invoice.data);
  const printed = useRef(false);
  useLightTheme();

  useEffect(() => {
    if (!ready || !autoPrint || printed.current) return;
    printed.current = true;
    void print();
  }, [ready, autoPrint, print]);

  return (
    <>
      <style>{withInvoice ? placardPageStyle : placardPageStyle + placardsOnlyStyle}</style>
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <p className="text-sm opacity-70">
          {withInvoice ? t("printHintTogether") : t("printHint")}
        </p>
        <Button className="btn-primary ms-auto" isDisabled={!ready} onPress={() => void print()}>
          {t("print")}
        </Button>
      </div>
      {error && <PrintError message={error} />}
      {placards.error ? (
        <Forbidden message={errorMessage(placards.error)} />
      ) : !placards.data ? (
        <p>{t("loading")}</p>
      ) : pallets.length === 0 ? (
        <p>{t("noPallets")}</p>
      ) : (
        <>
          {pallets.map((pallet) => (
            <Placard
              key={pallet.id}
              placards={placards.data}
              pallet={pallet}
              count={pallets.length}
            />
          ))}
          {withInvoice && <InvoiceDocument orderId={orderId} />}
        </>
      )}
    </>
  );
}

function Placard({
  placards,
  pallet,
  count,
}: {
  placards: Placards;
  pallet: PaperworkPallet;
  count: number;
}) {
  const t = useTranslations("placards");
  const format = useFormatter();
  const inches = (value: number | null) =>
    value === null ? "—" : format.number(value, { maximumFractionDigits: 1 });
  const place = [placards.city, placards.state].filter(Boolean).join(", ");

  return (
    <article
      className="placard grid min-h-[7in] grid-cols-[minmax(0,1fr)_auto] content-between gap-6 border border-base-300 p-6 print:border-0 print:p-0"
      data-testid="placard"
    >
      <div className="space-y-4">
        <p className="text-xl uppercase tracking-wide">{t("order")}</p>
        <p
          // Store order numbers are about five digits; a longer one steps down so it still fits.
          className={`break-all font-black leading-none ${placards.number.length > 6 ? "text-[5rem]" : "text-[9rem]"}`}
          data-testid="placard-number"
        >
          {placards.number}
        </p>
        <div className="space-y-1 text-3xl">
          <p className="font-bold">{placards.customerName}</p>
          {placards.company && <p>{placards.company}</p>}
          {place && <p>{place}</p>}
        </div>
      </div>
      <div
        role="img"
        aria-label={t("qrLabel", { number: placards.number })}
        className="w-56 [&>svg]:h-auto [&>svg]:w-full"
        data-testid="placard-qr"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG made by `qrcode` on our server from the order URL; no user input.
        dangerouslySetInnerHTML={{ __html: placards.qrSvg }}
      />
      <p className="text-6xl font-black" data-testid="placard-pallet">
        {t("palletOf", { position: pallet.position, count })}
      </p>
      <div className="self-end text-right text-2xl">
        <p>
          {t("size", {
            length: inches(pallet.lengthIn),
            width: inches(pallet.widthIn),
            height: inches(pallet.heightIn),
          })}
        </p>
        {pallet.weightOz !== null && (
          <p>
            {t("weight", {
              weight: format.number(pallet.weightOz / OZ_PER_LB, { maximumFractionDigits: 1 }),
            })}
          </p>
        )}
      </div>
    </article>
  );
}
