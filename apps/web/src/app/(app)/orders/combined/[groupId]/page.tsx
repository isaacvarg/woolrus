import { Id } from "@woolrus/contracts";
import { notFound } from "next/navigation";
import { CombinedOrderView } from "./combined-order-view";

/** The combined order page (SPEC-combined-orders "UI"); `combine.get` checks the reader. */
export default async function CombinedOrderPage({
  params,
}: {
  params: Promise<{ groupId: string }>;
}) {
  const groupId = Id.safeParse((await params).groupId);
  if (!groupId.success) notFound();
  return <CombinedOrderView groupId={groupId.data} />;
}
