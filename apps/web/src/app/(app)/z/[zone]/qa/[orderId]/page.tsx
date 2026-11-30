import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { currentActor } from "@/server/actor";
import { redirectToOrderZone } from "@/server/zones";
import { QaScreen } from "./qa-screen";

export default async function QaPage({ params }: PageProps<"/z/[zone]/qa/[orderId]">) {
  const { zone, orderId } = await params;
  const id = Id.safeParse(orderId);
  if (!id.success) notFound();
  // A link naming the wrong zone goes to the order's own.
  await redirectToOrderZone("qa", id.data, zone);
  const actor = await currentActor();

  return (
    <QaScreen
      orderId={id.data}
      userId={actor?.userId ?? null}
      // Only for showing the controls; the API checks again.
      canVerify={actor ? can(actor, "order.qa") : false}
      canPurchase={actor ? can(actor, "order.qa") && can(actor, "label.purchase") : false}
      canVoid={actor ? can(actor, "label.void") : false}
      canSettle={actor ? can(actor, "label.void") : false}
      canReport={actor ? can(actor, "issue.report") : false}
      canWriteCustomer={actor ? can(actor, "note.customer") : false}
    />
  );
}
