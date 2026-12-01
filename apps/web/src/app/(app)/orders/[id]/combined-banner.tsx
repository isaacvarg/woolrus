"use client";

import type { OrderView } from "@woolrus/contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useOrderNumbers } from "@/components/combined/combined-badge";

/** "Ships with #1240 (and #1251)" on every member of a combined order (SPEC-combined-orders "UI"). */
export function CombinedBanner({ order }: { order: OrderView }) {
  const t = useTranslations();
  const list = useOrderNumbers();
  if (!order.combined) return null;
  const others = order.combined.numbers.filter((n) => n !== order.number);
  return (
    <div role="status" className="alert alert-info flex flex-wrap" data-testid="ships-with">
      <span className="grow">{t("combined.shipsWith", { numbers: list(others) })}</span>
      <Link href={`/orders/combined/${order.combined.groupId}`} className="btn btn-sm">
        {t("combined.viewCombined")}
      </Link>
    </div>
  );
}
