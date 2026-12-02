import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { CombineSuggestions } from "./combine-suggestions";

/** Combine suggestions (SPEC-combined-orders "UI"): Admin only; the procedures check it too. */
export default async function CombineSuggestionsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <h1 className="text-3xl font-bold">{t("combined.suggestions.title")}</h1>
      {actor && can(actor, "order.combine") ? (
        <>
          <p className="text-base-content/70">{t("combined.suggestions.intro")}</p>
          <CombineSuggestions />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
