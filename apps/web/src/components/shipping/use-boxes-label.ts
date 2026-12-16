"use client";

import { useTranslations } from "next-intl";

/** "Box 3" or "Boxes 1+2": the boxes a shipment or label covers (SPEC-shipment-plans). */
export function useBoxesLabel() {
  const t = useTranslations();
  return (numbers: readonly number[]) =>
    t("qa.plans.boxes", { count: numbers.length, boxes: numbers.join("+") });
}

/** "Package 3" or "Packages 1 + 2": the same on the order page, whose cards are packages (issue #357). */
export function usePackagesLabel() {
  const t = useTranslations();
  return (numbers: readonly number[]) =>
    t("shipments.packages", { count: numbers.length, numbers: numbers.join(" + ") });
}
