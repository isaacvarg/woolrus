import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { InsertsManager } from "./inserts-manager";

export default async function InsertsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-3xl font-bold">{t("inserts.title")}</h1>
      {actor && can(actor, "insert.manage") ? (
        <>
          <p className="text-base-content/70">{t("inserts.intro")}</p>
          <InsertsManager />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
