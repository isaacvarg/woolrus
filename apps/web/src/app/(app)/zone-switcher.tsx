"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { type FloorZone, queuesFor, zonePath } from "@/lib/queues";
import { useZones } from "@/lib/zones";

/** The same queue in the other zone when it has one, else its Pending queue. */
function switchTarget(pathname: string, to: FloorZone) {
  const slug = /^\/z\/[^/]+\/queue\/([^/?]+)/.exec(pathname)?.[1];
  const queue = queuesFor(to).find((q) => q.slug === slug) ?? queuesFor(to)[0];
  return zonePath(to.id, `/queue/${queue?.slug ?? "pending"}`);
}

/**
 * Moves between the zones the user works in (SPEC-zones "Queues and UI"). Shown only to users with
 * more than one zone; opening a zone's area remembers it.
 */
export function ZoneSwitcher() {
  const t = useTranslations("zones.switcher");
  const pathname = usePathname();
  const { zones, current } = useZones();
  if (zones.length < 2) return null;

  return (
    <li className="mb-2">
      <nav aria-label={t("label")} className="flex flex-wrap gap-1 p-1 hover:bg-transparent">
        {zones.map((zone) => {
          const active = zone.id === current?.id;
          return (
            <Link
              key={zone.id}
              href={switchTarget(pathname, zone)}
              aria-current={active ? "true" : undefined}
              className={`btn btn-sm min-h-11 ${active ? "btn-primary" : "btn-ghost"}`}
            >
              {zone.name}
            </Link>
          );
        })}
      </nav>
    </li>
  );
}
