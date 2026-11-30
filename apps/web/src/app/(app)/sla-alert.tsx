"use client";

import { useQuery } from "@tanstack/react-query";
import type { SlaStage } from "@woolrus/contracts";
import { Clock } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Fragment } from "react";
import { orpc } from "@/lib/orpc";
import { type FloorZone, queuesFor, zonePath } from "@/lib/queues";

/**
 * Orders past their stage's SLA, above the dashboard tiles (SPEC-reporting "Home dashboard").
 * Reads `orders.counts`, so it refreshes on the same order events as the tiles and the sidebar.
 */
export function SlaAlert({ zone }: { zone: FloorZone | null }) {
  const late = useQuery({
    ...orpc.orders.counts.queryOptions({ input: { zoneId: zone?.id ?? "" } }),
    enabled: zone !== null,
  }).data?.late;
  return zone ? <SlaAlertStrip late={late} zone={zone} /> : null;
}

const LIST_SLOT = "\u{E000}";

/**
 * "3 in Packing and 1 in QA past SLA", each count a link to its queue in the zone, in the zone's
 * stage order; nothing while none is late. A freight zone has no Ready queue: its late Ready orders
 * link to the Freight board.
 */
export function SlaAlertStrip({
  late,
  zone,
}: {
  late: Record<SlaStage, number> | undefined;
  zone: Pick<FloorZone, "id" | "stageOrder" | "shippingMode">;
}) {
  const t = useTranslations("dashboard.slaAlert");
  const locale = useLocale();
  const stages: { stage: SlaStage; href: Route; count: number }[] = [
    ...queuesFor(zone).flatMap((queue) =>
      queue.stage === "ON_HOLD"
        ? []
        : [{ stage: queue.stage, href: zonePath(zone.id, `/queue/${queue.slug}?late=1`) }],
    ),
    ...(zone.shippingMode === "FREIGHT"
      ? [{ stage: "READY" as const, href: zonePath(zone.id, "/freight") }]
      : []),
  ].flatMap((s) => ((late?.[s.stage] ?? 0) > 0 ? [{ ...s, count: late?.[s.stage] ?? 0 }] : []));
  if (stages.length === 0) return null;

  // Join the links as the locale joins a list ("a, b and c"): format placeholders, then swap
  // each one for its link.
  const parts = new Intl.ListFormat(locale, { type: "conjunction" }).formatToParts(
    stages.map((s) => s.stage),
  );
  let previous = "start";
  const list = parts.map((part) => {
    const stage = stages.find((s) => s.stage === part.value);
    if (part.type !== "element" || !stage) {
      return <Fragment key={`after-${previous}`}>{part.value}</Fragment>;
    }
    previous = stage.stage;
    return (
      <Link
        key={stage.stage}
        href={stage.href}
        className="btn btn-sm min-h-11 border-warning-content/40 bg-warning-content/10 px-3 text-base text-warning-content hover:bg-warning-content/20"
      >
        {t(`stage.${stage.stage}`, { count: stage.count })}
      </Link>
    );
  });

  // Messages are plain ICU (no rich tags): place the links where the sentence puts `{list}`.
  const [before = "", after = ""] = t("summary", { list: LIST_SLOT }).split(LIST_SLOT);

  return (
    <div
      role="status"
      aria-label={t("label")}
      className="flex items-center gap-3 rounded-box bg-warning p-3 text-base text-warning-content"
      data-testid="sla-alert"
    >
      <Clock aria-hidden="true" className="size-6 shrink-0" />
      <p className="flex flex-wrap items-center gap-x-1 gap-y-2">
        {before}
        {list}
        {after}
      </p>
    </div>
  );
}
