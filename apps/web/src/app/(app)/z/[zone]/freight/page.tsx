import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { currentZones } from "@/server/zones";
import { FreightBoardScreen } from "./freight-board";

// The Freight board (SPEC-freight "Freight board"): a freight zone's packed orders, for booking.
// The zone layout already checked the zone; the API checks both again.
export default async function FreightBoardPage({ params }: PageProps<"/z/[zone]/freight">) {
  const { zone: zoneId } = await params;
  const zone = (await currentZones()).find((z) => z.id === zoneId);
  if (zone?.shippingMode !== "FREIGHT") notFound();
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-7xl space-y-6">
      <h1 className="text-3xl font-bold">{t("freightBoard.title")}</h1>
      {actor && can(actor, "freight.book") ? (
        <FreightBoardScreen zoneId={zoneId} canPickUp={can(actor, "freight.pickup")} />
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
