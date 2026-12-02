import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { currentActor } from "@/server/actor";
import { CombineSuggestionsLink } from "./combine/combine-suggestions-link";
import { OrdersTable } from "./orders-table";

export default async function OrdersPage() {
  const t = await getTranslations();
  const actor = await currentActor();

  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold">{t("nav.allOrders")}</h1>
        {actor && can(actor, "order.combine") && <CombineSuggestionsLink />}
      </header>
      {/* The table reads its view from the URL query. */}
      <Suspense fallback={<p>{t("common.loading")}</p>}>
        <OrdersTable canExport={actor !== null && can(actor, "report.read")} />
      </Suspense>
    </section>
  );
}
