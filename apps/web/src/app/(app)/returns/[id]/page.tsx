import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { currentActor } from "@/server/actor";
import { ReturnView } from "./return-view";

export default async function ReturnPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  const actor = await currentActor();
  // Only for showing the actions; the API checks it again.
  return (
    <ReturnView
      id={id.data}
      canManage={actor ? can(actor, "return.manage") : false}
      canReceive={actor ? can(actor, "return.receive") : false}
      canWriteCustomer={actor ? can(actor, "note.customer") : false}
    />
  );
}
