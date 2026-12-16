"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/fields";
import { orpc } from "@/lib/orpc";
import { CheckLabelButton } from "./check-label-button";
import { useBoxesLabel } from "./use-boxes-label";

/**
 * In the force-status dialog of a Completed order refused for live labels (SPEC-shipping "Force
 * status says why"): each live label with its provider and the check there, and the way to void them
 * all and send the order back. Once none is live it says so, and forcing again goes through.
 */
export function ForceStatusLabels({
  orderId,
  fallback,
  onSendBack,
}: {
  orderId: string;
  /** The refusal as text, shown until the labels are loaded. */
  fallback: ReactNode;
  onSendBack: () => void;
}) {
  const t = useTranslations();
  const boxes = useBoxesLabel();
  const labels = useQuery(orpc.shipping.shippedLabels.queryOptions({ input: { orderId } }));

  if (!labels.data) return fallback;
  if (labels.data.length === 0) {
    return (
      <p role="status" className="alert alert-success">
        {t("forceLabels.noneLive")}
      </p>
    );
  }
  return (
    <div className="space-y-3" data-testid="force-status-labels">
      <p role="alert" className="alert alert-warning">
        {t("forceLabels.refused")}
      </p>
      <ul className="divide-y divide-base-300">
        {labels.data.map((label) => (
          <li key={label.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
            <div>
              {boxes(label.packageNumbers)}
              <span className="ms-2 opacity-70">
                {t(`settings.shipping.names.${label.provider}`)}
                {label.trackingNumber ? ` · ${label.trackingNumber}` : ""}
              </span>
              {label.status === "PURCHASING" && (
                <p className="text-error text-sm">{t("shippedLabels.unconfirmed")}</p>
              )}
            </div>
            <CheckLabelButton orderId={orderId} labelId={label.id} />
          </li>
        ))}
      </ul>
      <Button className="btn-error" onPress={onSendBack}>
        {t("sendBack.title")}
      </Button>
    </div>
  );
}
