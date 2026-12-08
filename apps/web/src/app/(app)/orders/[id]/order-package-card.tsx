"use client";

import type { OrderPackageSummary } from "@woolrus/contracts";
import { EllipsisVertical, Tag } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { LotList } from "@/components/lots/lot-list";
import { NoteCount } from "@/components/notes/note-count";
import { ItemThumb } from "@/components/products/item-thumb";
import { useBoxesLabel } from "@/components/shipping/use-boxes-label";
import { Button } from "@/components/ui/fields";
import { Menu, MenuItem } from "@/components/ui/menu";
import { money } from "@/lib/money";

// A package on the order's Overview tab (issue #317): its number, label cost, note count and actions
// menu; the label's boxes when it covers several, and this box's tracking number; the box, size and weight; then its contents as thumbnails that expand to names and lots.

export function OrderPackageCard({
  pkg,
  summary,
  onAddNote,
}: {
  pkg: OrderPackageSummary;
  /** The box, size and weight (`PackageSummary`), passed in so the card renders without settings. */
  summary: ReactNode;
  onAddNote: () => void;
}) {
  const t = useTranslations();
  const boxes = useBoxesLabel();
  return (
    <li className="rounded-box bg-base-100 p-4 shadow-sm" data-testid="order-package">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-semibold">
          {t(pkg.discarded ? "order.packageDiscarded" : "order.package", { number: pkg.number })}
          {pkg.liveLabel && <LabelCost cost={pkg.labelCost} />}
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
      {pkg.liveLabel && (pkg.labelBoxes.length > 1 || pkg.trackingNumber) && (
        <p className="text-sm opacity-70" data-testid="order-package-label">
          {pkg.labelBoxes.length > 1 && t("order.labelBoxes", { boxes: boxes(pkg.labelBoxes) })}
          {pkg.labelBoxes.length > 1 && pkg.trackingNumber && " · "}
          {pkg.trackingNumber && t("order.tracking", { number: pkg.trackingNumber })}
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
