"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { orpc } from "@/lib/orpc";
import { queuesFor, zonePath } from "@/lib/queues";
import { useZones } from "@/lib/zones";
import { ZoneSwitcher } from "./zone-switcher";

/**
 * The current zone's queue links, in its stage order, with live counts (FR-LIST-01, SPEC-zones
 * "Queues and UI"). Counts refresh with the queue queries they share keys with. A freight zone
 * also links its Pallet paperwork list for Admin and QA (`paperwork`, SPEC-freight).
 */
export function QueueNav({ paperwork = false }: { paperwork?: boolean }) {
  const t = useTranslations();
  const pathname = usePathname();
  const { current } = useZones();
  const counts = useQuery({
    ...orpc.orders.counts.queryOptions({ input: { zoneId: current?.id ?? "" } }),
    enabled: current !== null,
  });
  const showPaperwork = paperwork && current?.shippingMode === "FREIGHT";
  const waitingPaperwork = useQuery({
    ...orpc.freightPaperwork.list.queryOptions({
      input: { zoneId: current?.id ?? "", tab: "pending" },
    }),
    enabled: showPaperwork,
  });
  const voidCounts = useQuery(orpc.voids.counts.queryOptions());
  const issueCounts = useQuery(orpc.issues.counts.queryOptions());

  return (
    <>
      <li className="menu-title">{t("nav.queues")}</li>
      <ZoneSwitcher />
      {(current ? queuesFor(current) : []).map((queue) => {
        const href = zonePath(current?.id ?? "", `/queue/${queue.slug}`);
        return (
          <li key={queue.stage}>
            <Link href={href} className={pathname === href ? "menu-active" : undefined}>
              <span className="grow">{t(queue.label)}</span>
              <span className="badge badge-sm">{counts.data?.[queue.stage] ?? "…"}</span>
            </Link>
          </li>
        );
      })}
      {showPaperwork && current && (
        <li>
          <Link
            href={zonePath(current.id, "/paperwork")}
            className={pathname === zonePath(current.id, "/paperwork") ? "menu-active" : undefined}
          >
            <span className="grow">{t("nav.palletPaperwork")}</span>
            <span className="badge badge-sm" data-testid="paperwork-count">
              {waitingPaperwork.data?.rows.length ?? "…"}
            </span>
          </Link>
        </li>
      )}
      <li>
        <Link href="/orders" className={pathname === "/orders" ? "menu-active" : undefined}>
          {t("nav.allOrders")}
        </Link>
      </li>
      <li>
        <Link href="/voids" className={pathname === "/voids" ? "menu-active" : undefined}>
          <span className="grow">{t("nav.voids")}</span>
          <span className="badge badge-sm" data-testid="voids-count">
            {voidCounts.data?.unresolvedOrders ?? "…"}
          </span>
        </Link>
      </li>
      <li>
        <Link href="/issues" className={pathname === "/issues" ? "menu-active" : undefined}>
          <span className="grow">{t("nav.issues")}</span>
          {(issueCounts.data?.openCritical ?? 0) > 0 && (
            <span
              className="badge badge-error badge-sm"
              data-testid="issues-critical"
              title={t("issues.page.openCritical")}
            >
              <span aria-hidden="true">⚠</span>
              <span className="sr-only">{t("issues.page.critical")}</span>
            </span>
          )}
          <span className="badge badge-sm" data-testid="issues-count">
            {issueCounts.data?.open ?? "…"}
          </span>
        </Link>
      </li>
    </>
  );
}
