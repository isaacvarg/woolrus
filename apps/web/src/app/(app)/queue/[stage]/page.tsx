import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { zonePath } from "@/lib/queues";
import { queryOf, rememberedZoneId } from "@/server/zones";

// Queues moved under the zone (`/z/<zone>/queue/<stage>`, SPEC-zones "Queues and UI"). The old URL
// opens the same queue in the zone the user works in now, keeping `?late=1`.
export default async function OldQueuePage({ params, searchParams }: PageProps<"/queue/[stage]">) {
  const { stage } = await params;
  const zoneId = await rememberedZoneId();
  if (zoneId) redirect(zonePath(zoneId, `/queue/${stage}${queryOf(await searchParams)}`));
  const t = await getTranslations();
  return <p className="mx-auto max-w-xl text-lg">{t("zones.access.none")}</p>;
}
