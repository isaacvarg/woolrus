import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { currentZones } from "@/server/zones";
import { PaperworkList } from "./paperwork-list";

// Pallet paperwork (SPEC-freight): Admin and QA print each freight order's placards and invoice,
// then hand them to the packer. Only in freight zones; the API checks the permission and zone again.
export default async function PaperworkPage({ params }: PageProps<"/z/[zone]/paperwork">) {
  const { zone } = await params;
  const actor = await currentActor();
  const current = (await currentZones()).find((z) => z.id === zone);
  if (!actor || !can(actor, "freight.paperwork") || current?.shippingMode !== "FREIGHT") notFound();
  const t = await getTranslations();
  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <h1 className="text-3xl font-bold">{t("paperwork.title")}</h1>
      <PaperworkList zoneId={zone} />
    </section>
  );
}
