import { can } from "@woolrus/core";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { GeneralSection } from "./general-form";
import { IntegrationsSection } from "./integrations";

export default async function SettingsPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-3xl font-bold">{t("settings.title")}</h1>
      {actor && can(actor, "settings.manage") ? (
        <>
          <GeneralSection />
          <Link
            href="/settings/pick-groups"
            className="block rounded-box bg-base-100 p-4 shadow-sm hover:bg-base-200"
          >
            <span className="font-semibold">{t("pickGroups.manage")}</span>
            <span className="block text-sm text-base-content/70">{t("pickGroups.manageHint")}</span>
          </Link>
          <IntegrationsSection />
        </>
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      )}
    </section>
  );
}
