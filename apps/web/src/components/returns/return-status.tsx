"use client";

import type { ReturnStatus } from "@woolrus/contracts";
import { useTranslations } from "next-intl";

const tone: Record<ReturnStatus, string> = {
  APPROVED: "badge-info",
  LABEL_SENT: "badge-info",
  RECEIVED: "badge-warning",
  INSPECTED: "badge-warning",
  UNANNOUNCED: "badge-warning",
  CLOSED: "badge-success",
  REJECTED: "badge-ghost",
};

/** A return's status in words; the colour only repeats it. */
export function ReturnStatusBadge({ status }: { status: ReturnStatus }) {
  const t = useTranslations();
  return (
    <span className={`badge ${tone[status]}`} data-testid="return-status">
      {t(`returns.status.${status}`)}
    </span>
  );
}
