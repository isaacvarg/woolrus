import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { Forbidden } from "../../../../report-shell";
import { InvoiceSheet } from "./invoice-sheet";

// The customer invoice for any order (SPEC-freight "Pallet paperwork"): `invoice.print`. Portrait
// letter, printed with the browser's print dialog like the report pages.
export default async function InvoicePrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const actor = await currentActor();
  if (!actor || !can(actor, "invoice.print")) {
    return <Forbidden message={(await getTranslations())("errors.forbidden")} />;
  }
  const search = await searchParams;
  // `record=1`: opened from Pallet paperwork, so printing marks the invoice printed (freight.paperwork).
  const record = search.record === "1" && can(actor, "freight.paperwork");
  return <InvoiceSheet orderId={id.data} autoPrint={search.print === "1"} record={record} />;
}
