import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { currentActor } from "@/server/actor";
import { redirectToOrderZone } from "@/server/zones";
import { PickScreen } from "./pick-screen";

export default async function PickPage({ params }: PageProps<"/z/[zone]/pick/[orderId]">) {
  const { zone, orderId } = await params;
  const id = Id.safeParse(orderId);
  if (!id.success) notFound();
  // A link naming the wrong zone goes to the order's own.
  await redirectToOrderZone("pick", id.data, zone);
  const actor = await currentActor();

  return (
    <PickScreen
      orderId={id.data}
      userId={actor?.userId ?? null}
      canPack={actor ? can(actor, "order.pack") : false}
      canVoid={actor ? can(actor, "void.create") : false}
      canReport={actor ? can(actor, "issue.report") : false}
      canWriteCustomer={actor ? can(actor, "note.customer") : false}
    />
  );
}
