import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { configLinks } from "./links";

/** One card per configuration page this actor may open; the sidebar has a single link here. */
export default async function ConfigsPage() {
  const t = await getTranslations();
  const actor = await currentActor();
  const links = actor ? configLinks(actor) : [];

  return (
    <section className="mx-auto max-w-5xl space-y-6">
      <h1 className="text-3xl font-bold">{t("configs.title")}</h1>
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {links.map(({ href, label, hint, icon: Icon }) => (
          <li key={href}>
            <Link
              href={href}
              // Named by its title alone; the hint is its description.
              aria-label={t(label)}
              aria-describedby={`${label}-hint`}
              className="flex h-full min-h-28 items-start gap-4 rounded-box border border-base-300 bg-base-100 p-5 shadow-sm transition hover:border-primary hover:bg-base-200 focus-visible:outline-2 focus-visible:outline-primary"
            >
              <Icon aria-hidden="true" className="size-8 shrink-0 text-primary" />
              <span className="flex flex-col gap-1">
                <span className="text-lg font-semibold">
                  {t(label)}
                </span>
                <span id={`${label}-hint`} className="text-sm text-base-content/70">
                  {t(hint)}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
