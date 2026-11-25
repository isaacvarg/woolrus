import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { Forbidden } from "../../../../report-shell";
import { PlacardSheet } from "./placard-sheet";

// A freight order's pallet placards (SPEC-freight "Pallet paperwork"): `freight.paperwork`.
// Landscape letter, one page per pallet. `?invoice=1` (print together) adds the invoice after them.
export default async function PlacardsPrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const actor = await currentActor();
  if (!actor || !can(actor, "freight.paperwork")) {
    return <Forbidden message={(await getTranslations())("errors.forbidden")} />;
  }
  const search = await searchParams;
  return (
    <PlacardSheet
      orderId={id.data}
      autoPrint={search.print === "1"}
      withInvoice={search.invoice === "1"}
    />
  );
}
