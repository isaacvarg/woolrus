"use client";

import { useQuery } from "@tanstack/react-query";
import type { BoxDimensionsShown, PackageMeasures, WeightDisplay } from "@woolrus/contracts";
import { formatWeight } from "@woolrus/core/format";
import { Box, Ruler, Weight } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { orpc } from "@/lib/orpc";

// A package's box, size and weight with the pack screen's icons (issue #296). The order's Overview
// and Shipping tabs and the QA screen all show it.

/** Reads the store's weight unit and inside/outside dimensions setting, then shows the package. */
export function PackageSummary({ pkg, className }: { pkg: PackageMeasures; className?: string }) {
  const settings = useQuery(orpc.settings.public.queryOptions());
  // Until settings load, use the schema defaults so the card isn't held back.
  return (
    <PackageSummaryView
      pkg={pkg}
      weightDisplay={settings.data?.weightDisplay ?? "LB_OZ"}
      dimensionsShown={settings.data?.boxDimensionsShown ?? "INSIDE"}
      className={className}
    />
  );
}

export function PackageSummaryView({
  pkg,
  weightDisplay,
  dimensionsShown,
  className = "",
}: {
  pkg: PackageMeasures;
  weightDisplay: WeightDisplay;
  dimensionsShown: BoxDimensionsShown;
  className?: string;
}) {
  const t = useTranslations();
  const locale = useLocale();
  // A custom size or pallet has only its own dimensions, the same either way.
  const size = dimensionsShown === "OUTSIDE" ? pkg.outerDimensions : pkg.dimensions;
  const name =
    pkg.kind === "PALLET"
      ? t("packageSummary.pallet")
      : (pkg.boxName ?? (size ? t("packageSummary.custom") : t("packageSummary.noBox")));
  return (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${className}`}>
      <span className="flex items-center gap-1.5 font-semibold" data-testid="package-box">
        <Box className="size-4 shrink-0" aria-hidden="true" />
        {name}
      </span>
      <span className="flex items-center gap-1.5 tabular-nums" data-testid="package-dimensions">
        <Ruler className="size-4 shrink-0" aria-hidden="true" />
        <span className="sr-only">{t("packageSummary.dimensions")}:</span>
        {size ? (
          t("pack.dimensions", {
            length: size.lengthIn,
            width: size.widthIn,
            height: size.heightIn,
          })
        ) : (
          <Missing />
        )}
      </span>
      <span
        className="flex items-center gap-1.5 font-semibold tabular-nums"
        data-testid="package-weight"
      >
        <Weight className="size-4 shrink-0" aria-hidden="true" />
        <span className="sr-only">{t("packageSummary.weight")}:</span>
        {pkg.weightOz === null ? <Missing /> : formatWeight(pkg.weightOz, weightDisplay, locale)}
      </span>
    </div>
  );
}

function Missing() {
  const t = useTranslations();
  return (
    <>
      <span aria-hidden="true" className="font-normal opacity-60">
        —
      </span>
      <span className="sr-only">{t("packageSummary.missing")}</span>
    </>
  );
}
