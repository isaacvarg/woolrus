"use client";

import type { OrderPackageSummary } from "@woolrus/contracts";
import { EllipsisVertical, Tag } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { LotList } from "@/components/lots/lot-list";
import { NoteCount } from "@/components/notes/note-count";
import { ItemThumb } from "@/components/products/item-thumb";
import { usePackagesLabel } from "@/components/shipping/use-boxes-label";
import { Button } from "@/components/ui/fields";
import { Menu, MenuItem } from "@/components/ui/menu";
import { money } from "@/lib/money";

// A package on the order's Overview tab (issue #317): its number, label service and cost, note count
// and actions menu; its tracking number; the box, size and weight; then its contents as thumbnails
// that expand to names and lots. Packages on one label sit in one card that shows the service and
// cost once (issue #357).

export type OverviewShipment = { key: string; packages: OrderPackageSummary[] };

/** Packages that share a live label together, the rest each alone, by first package number. */
export function groupByLabel(packages: readonly OrderPackageSummary[]): OverviewShipment[] {
  const groups = new Map<string, OrderPackageSummary[]>();
  for (const pkg of packages) {
    const key =
      pkg.liveLabel && pkg.labelBoxes.length > 1 ? `label-${pkg.labelBoxes.join("+")}` : pkg.id;
    groups.set(key, [...(groups.get(key) ?? []), pkg]);
  }
  return [...groups].map(([key, members]) => ({ key, packages: members }));
}

/** The order's live labels, each with the packages it covers. */
export function liveLabels(packages: readonly OrderPackageSummary[]): OverviewShipment[] {
  return groupByLabel(packages.filter((p) => p.liveLabel && !p.discarded));
}

/** "3 packages · 2 labels · $103.82 total", once a label is bought; no total if a price is unknown. */
export function PackagesSummary({ packages }: { packages: readonly OrderPackageSummary[] }) {
  const t = useTranslations();
  const format = useFormatter();
  const kept = packages.filter((p) => !p.discarded);
  // A label's price is on its first package only.
  const labels = liveLabels(packages).map(
    (s) => s.packages.find((p) => p.labelCost)?.labelCost ?? null,
  );
  const currency = labels[0]?.currency;
  if (labels.length === 0) return null;
  const known = labels.every((cost) => cost !== null && cost.currency === currency);
  const total = labels.reduce((sum, cost) => sum + (cost?.amountCents ?? 0), 0);
  return (
    <p className="text-sm tabular-nums opacity-70" data-testid="packages-summary">
      {[
        t("shipments.packageCount", { count: kept.length }),
        t("shipments.labelCount", { count: labels.length }),
        ...(known ? [t("shipments.total", { amount: money(format, total, currency) })] : []),
      ].join(" · ")}
    </p>
  );
}

/** Packages that ship together: their label's service and price once, then a card for each. */
export function OrderShipmentCard({
  packages,
  children,
}: {
  packages: readonly OrderPackageSummary[];
  /** An `OrderPackageCard` per package. */
  children: ReactNode;
}) {
  const t = useTranslations();
  const name = usePackagesLabel();
  const service = packages.find((p) => p.labelService)?.labelService;
  const title = name(packages.map((p) => p.number));
  return (
    <li className="rounded-box bg-base-100 p-4 shadow-sm" data-testid="order-shipment">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold">{title}</span>
        <span className="badge badge-info badge-outline">{t("shipments.together")}</span>
        {service && <span className="text-sm opacity-70">{service}</span>}
        <span className="ms-auto">
          <LabelCost cost={packages.find((p) => p.labelCost)?.labelCost ?? null} />
        </span>
      </div>
      <ul className="mt-3 grid gap-2 md:grid-cols-2" aria-label={title}>
        {children}
      </ul>
    </li>
  );
}

export function OrderPackageCard({
  pkg,
  summary,
  grouped = false,
  onAddNote,
}: {
  pkg: OrderPackageSummary;
  /** The box, size and weight (`PackageSummary`), passed in so the card renders without settings. */
  summary: ReactNode;
  /** Inside an `OrderShipmentCard`, which shows the label's service and price for all of them. */
  grouped?: boolean;
  onAddNote: () => void;
}) {
  const t = useTranslations();
  return (
    <li
      className={`rounded-box p-4 ${grouped ? "border border-base-300" : "bg-base-100 shadow-sm"}`}
      data-testid="order-package"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-semibold">
          {t(pkg.discarded ? "order.packageDiscarded" : "order.package", { number: pkg.number })}
          {pkg.liveLabel && !grouped && <LabelCost cost={pkg.labelCost} />}
        </div>
        <span className="inline-flex items-center gap-1">
          <NoteCount count={pkg.noteCount} />
          <Menu
            label={t("order.packageMenu", { number: pkg.number })}
            trigger={<EllipsisVertical className="size-5" aria-hidden="true" />}
            triggerClassName="btn-ghost btn-square min-h-12 min-w-12"
          >
            <MenuItem onAction={onAddNote}>{t("order.packageAddNote")}</MenuItem>
          </Menu>
        </span>
      </div>
      {pkg.liveLabel && ((!grouped && pkg.labelService) || pkg.trackingNumber) && (
        <p className="text-sm opacity-70" data-testid="order-package-label">
          {[
            grouped ? null : pkg.labelService,
            pkg.trackingNumber && t("order.tracking", { number: pkg.trackingNumber }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {summary}
      <PackageContents pkg={pkg} />
    </li>
  );
}

/** A tag icon and what the live label cost; just "Label" when the price isn't known. */
export function LabelCost({ cost }: { cost: OrderPackageSummary["labelCost"] }) {
  const t = useTranslations();
  const format = useFormatter();
  const price = cost ? money(format, cost.amountCents, cost.currency) : null;
  return (
    <span
      className="badge badge-info gap-1 tabular-nums"
      data-testid="order-package-label-cost"
      title={price ? t("order.labelCost", { cost: price }) : undefined}
    >
      <Tag className="size-3.5" aria-hidden="true" />
      {price ? (
        <>
          <span className="sr-only">{t("order.labelCost", { cost: price })}</span>
          <span aria-hidden="true">{price}</span>
        </>
      ) : (
        t("order.liveLabel")
      )}
    </span>
  );
}

/**
 * Collapsed: a thumbnail per line with its quantity. Expanded: names ×qty and the lots, as the pack
 * screen shows them. The whole strip is the toggle.
 */
export function PackageContents({ pkg }: { pkg: OrderPackageSummary }) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (pkg.items.length === 0) return null;
  return (
    <div className="mt-2">
      <Button
        className="btn-ghost h-auto min-h-12 w-full flex-wrap justify-start gap-3 p-2 font-normal"
        aria-label={t("order.packageContents", { number: pkg.number })}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onPress={() => setOpen((v) => !v)}
        data-testid="order-package-contents"
      >
        {pkg.items.map((item) => (
          <span key={item.orderItemId} className="indicator" title={item.name}>
            <span className="indicator-item badge badge-neutral badge-sm tabular-nums">
              ×{item.quantity}
            </span>
            <ItemThumb url={item.imageUrl} className="size-10" />
          </span>
        ))}
      </Button>
      {open && (
        <div id={panelId}>
          <ul className="mt-1 text-sm" data-testid="order-package-items">
            {pkg.items.map((item) => (
              <li key={item.orderItemId}>
                {item.name} ×{item.quantity}
              </li>
            ))}
          </ul>
          <LotList items={pkg.items} />
        </div>
      )}
    </div>
  );
}
