import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { ZonesManager } from "./zones-manager";

export default async function ZonesPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-3xl font-bold">{t("zones.title")}</h1>
      {actor && can(actor, "zone.manage") ? (
        <>
          <p className="text-base-content/70">{t("zones.intro")}</p>
          <ZonesManager />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
