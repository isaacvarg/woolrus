import { redirectToOrderZone } from "@/server/zones";

// The pack screen moved under the zone (`/z/<zone>/pack/<id>`, SPEC-zones "Queues and UI"). The old
// URL opens it in the order's zone.
export default async function OldPackPage({ params }: PageProps<"/pack/[orderId]">) {
  await redirectToOrderZone("pack", (await params).orderId);
  return null;
}
