import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { currentActor } from "@/server/actor";
import { ReceiveScreen } from "./receive-screen";

export default async function ReceiveReturnPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const t = await getTranslations();
  const actor = await currentActor();
  if (!actor || !can(actor, "return.receive")) {
    return (
      <p role="alert" className="alert alert-error">
        {t("errors.forbidden")}
      </p>
    );
  }
  return <ReceiveScreen id={id.data} canWriteCustomer={can(actor, "note.customer")} />;
}
