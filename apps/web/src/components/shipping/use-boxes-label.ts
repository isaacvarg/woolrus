"use client";

import { useTranslations } from "next-intl";

/** "Box 3" or "Boxes 1+2": the boxes a shipment or label covers (SPEC-shipment-plans). */
export function useBoxesLabel() {
  const t = useTranslations();
  return (numbers: readonly number[]) =>
    t("qa.plans.boxes", { count: numbers.length, boxes: numbers.join("+") });
}
