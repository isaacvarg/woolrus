import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { KitsManager } from "./kits-manager";
import { PackSuggestions } from "./pack-suggestions";

export default async function KitsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-3xl font-bold">{t("kits.title")}</h1>
      {actor && can(actor, "kit.manage") ? (
        <>
          <p className="text-base-content/70">{t("kits.intro")}</p>
          <KitsManager />
          <PackSuggestions />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
