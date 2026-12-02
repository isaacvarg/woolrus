"use client";

import type { OrderCombined } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";

/** "#1234, #1240 and #1251", in the viewer's language. */
export function useOrderNumbers() {
  const format = useFormatter();
  return (numbers: readonly string[]) =>
    format.list(
      numbers.map((n) => `#${n}`),
      { type: "conjunction" },
    );
}

/**
 * The **Combined** badge (SPEC-combined-orders "UI"): the member count, the numbers on hover, and a
 * link to the combined order page.
 */
export function CombinedBadge({
  combined,
  number,
  size = "md",
}: {
  combined: NonNullable<OrderCombined>;
  /** The order the badge is on: left out of the tooltip's list. */
  number: string;
  size?: "md" | "lg";
}) {
  const t = useTranslations();
  const list = useOrderNumbers();
  const others = combined.numbers.filter((n) => n !== number);
  const title = t("combined.badgeTitle", { numbers: list(others) });
  return (
    <Link
      href={`/orders/combined/${combined.groupId}`}
      title={title}
      aria-label={title}
      className={`badge badge-secondary gap-1 ${size === "lg" ? "badge-lg" : ""}`}
      data-testid="combined-badge"
    >
      {t("combined.badge")}
      <span className="tabular-nums opacity-80">×{combined.numbers.length}</span>
    </Link>
  );
}
