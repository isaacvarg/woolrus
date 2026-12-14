import { Id } from "@woolrus/contracts";
import { notFound } from "next/navigation";
import { ReturnView } from "./return-view";

export default async function ReturnPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Id.safeParse((await params).id);
  if (!id.success) notFound();
  return <ReturnView id={id.data} />;
}
