import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { CarriersManager } from "./carriers-manager";
import { FreightSwitchesSection } from "./freight-switches";

export default async function FreightSettingsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-3xl font-bold">{t("freightSettings.title")}</h1>
      {actor && can(actor, "freight.manage") ? (
        <>
          <p className="text-base-content/70">{t("freightSettings.intro")}</p>
          <FreightSwitchesSection />
          <CarriersManager />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
