import { redirectToOrderZone } from "@/server/zones";

// The qa screen moved under the zone (`/z/<zone>/qa/<id>`, SPEC-zones "Queues and UI"). The old
// URL opens it in the order's zone.
export default async function OldQaPage({ params }: PageProps<"/qa/[orderId]">) {
  await redirectToOrderZone("qa", (await params).orderId);
  return null;
}
