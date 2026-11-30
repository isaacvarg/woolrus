import { Id } from "@woolrus/contracts";
import { boxPickerColumns, can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { currentActor, currentUser } from "@/server/actor";
import { redirectToOrderZone } from "@/server/zones";
import { PackScreen } from "./pack-screen";

export default async function PackPage({ params }: PageProps<"/z/[zone]/pack/[orderId]">) {
  const { zone, orderId } = await params;
  const id = Id.safeParse(orderId);
  if (!id.success) notFound();
  // A link naming the wrong zone goes to the order's own.
  await redirectToOrderZone("pack", id.data, zone);
  const actor = await currentActor();
  const user = await currentUser();

  return (
    <PackScreen
      orderId={id.data}
      userId={actor?.userId ?? null}
      // Only for showing the button; the API checks it again.
      canVoid={actor ? can(actor, "void.create") : false}
      canReport={actor ? can(actor, "issue.report") : false}
      canWriteCustomer={actor ? can(actor, "note.customer") : false}
      // The signed-in user's choice (SPEC-packing A2); it follows them to every station.
      boxPickerColumns={user ? boxPickerColumns(user.boxPickerColumns) : 1}
    />
  );
}
