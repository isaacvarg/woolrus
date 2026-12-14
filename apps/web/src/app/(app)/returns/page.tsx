import { can } from "@woolrus/core";
import { getTranslations } from "next-intl/server";
import { ReceiveBox } from "@/components/returns/receive-box";
import { currentActor } from "@/server/actor";
import { ReturnsList, type ReturnsTab } from "./returns-list";

export default async function ReturnsPage({ searchParams }: PageProps<"/returns">) {
  const { tab } = await searchParams;
  const t = await getTranslations();
  const actor = await currentActor();

  if (!actor || !can(actor, "return.receive")) {
    return (
      <section className="mx-auto max-w-5xl space-y-6">
        <h1 className="text-3xl font-bold">{t("returns.list.title")}</h1>
        <p role="alert" className="alert alert-error">
          {t("errors.forbidden")}
        </p>
      </section>
    );
  }

  // Receivers work the parcels; the money tabs are the admins' (SPEC-returns "Reads").
  const tabs: ReturnsTab[] = can(actor, "return.manage")
    ? ["expected", "inspect", "refund", "closed"]
    : ["expected", "inspect"];
  const initialTab = tabs.find((name) => name === tab) ?? "expected";

  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold">{t("returns.list.title")}</h1>
        <ReceiveBox />
      </div>
      <ReturnsList tabs={tabs} initialTab={initialTab} />
    </section>
  );
}
