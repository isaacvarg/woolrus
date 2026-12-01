"use client";

import { useTranslations } from "next-intl";

/**
 * Which order of a combined order units belong to, "#1234 ×2" (SPEC-combined-orders "Packing"):
 * on a pack line and on a packed line in a box. Without a count, just the order's number.
 */
export function OrderChip({ number, count }: { number: string; count?: number }) {
  const t = useTranslations();
  return (
    <span
      className="badge badge-secondary badge-outline tabular-nums"
      role="img"
      aria-label={
        count === undefined ? `#${number}` : t("combined.orderChipLabel", { number, count })
      }
      data-testid="order-chip"
    >
      {count === undefined ? `#${number}` : t("combined.orderChip", { number, count })}
    </span>
  );
}
