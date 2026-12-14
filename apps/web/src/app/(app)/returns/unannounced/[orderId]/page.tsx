import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { UnannouncedScreen } from "./unannounced-screen";

export default async function UnannouncedReturnPage({
  params,
}: {
  params: Promise<{ orderId: string }>;
}) {
  const orderId = Id.safeParse((await params).orderId);
  if (!orderId.success) notFound();
  const t = await getTranslations();
  const actor = await currentActor();
  if (!actor || !can(actor, "return.receive")) {
    return (
      <p role="alert" className="alert alert-error">
        {t("errors.forbidden")}
      </p>
    );
  }
  return <UnannouncedScreen orderId={orderId.data} />;
}
