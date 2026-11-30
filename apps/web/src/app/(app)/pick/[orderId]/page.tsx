import { redirectToOrderZone } from "@/server/zones";

// The pick screen moved under the zone (`/z/<zone>/pick/<id>`, SPEC-zones "Queues and UI"). The old
// URL opens it in the order's zone.
export default async function OldPickPage({ params }: PageProps<"/pick/[orderId]">) {
  await redirectToOrderZone("pick", (await params).orderId);
  return null;
}
