import { notFound } from "next/navigation";
import { RememberZone } from "@/lib/zones";
import { currentZones } from "@/server/zones";

// A zone's area on the floor (SPEC-zones "Queues and UI"): its queues and order screens. Only for
// zones the actor works in; the API refuses the rest on its own. Opening it remembers the zone.
export default async function ZoneLayout({ children, params }: LayoutProps<"/z/[zone]">) {
  const { zone } = await params;
  if (!(await currentZones()).some((z) => z.id === zone)) notFound();
  return (
    <>
      <RememberZone zoneId={zone} />
      {children}
    </>
  );
}
