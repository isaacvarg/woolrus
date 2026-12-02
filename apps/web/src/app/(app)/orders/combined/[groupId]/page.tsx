import { Id } from "@woolrus/contracts";
import { can } from "@woolrus/core";
import { notFound } from "next/navigation";
import { currentActor } from "@/server/actor";
import { CombinedOrderView } from "./combined-order-view";

/** The combined order page (SPEC-combined-orders "UI"); `combine.get` checks the reader. */
export default async function CombinedOrderPage({
  params,
}: {
  params: Promise<{ groupId: string }>;
}) {
  const groupId = Id.safeParse((await params).groupId);
  if (!groupId.success) notFound();
  const actor = await currentActor();
  return (
    <CombinedOrderView
      groupId={groupId.data}
      canCombine={actor !== null && can(actor, "order.combine")}
    />
  );
}
