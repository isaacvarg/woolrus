import { can, loadSettings } from "@woolrus/core";
import { db } from "@woolrus/db";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { StationsManager } from "./stations-manager";

export default async function StationsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-5xl space-y-6">
      <h1 className="text-3xl font-bold">{t("stations.title")}</h1>
      {actor && can(actor, "station.manage") ? (
        // Registering needs a personal session; on a station the server would refuse it.
        <StationsManager
          canRegister={actor.stationId === null}
          defaultIdleLockMinutes={(await loadSettings(db)).stationIdleLockMinutes}
        />
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
