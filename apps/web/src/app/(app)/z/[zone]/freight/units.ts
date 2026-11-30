"use client";

import { useFormatter, useTranslations } from "next-intl";

/** Pallet weights are stored in ounces; freight is quoted in pounds. */
export function useFreightUnits() {
  const t = useTranslations("freightBoard");
  const format = useFormatter();
  return {
    pounds: (oz: number) =>
      t("pounds", { weight: format.number(oz / 16, { maximumFractionDigits: 1 }) }),
    dims: (p: { lengthIn: number; widthIn: number; heightIn: number }) =>
      t("dimensions", {
        length: format.number(p.lengthIn),
        width: format.number(p.widthIn),
        height: format.number(p.heightIn),
      }),
  };
}
