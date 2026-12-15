"use client";

import { useQuery } from "@tanstack/react-query";
import type { QualityIssueView } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/fields";
import { orpc } from "@/lib/orpc";
import { StartReturnDialog } from "./start-return-dialog";

/**
 * **Start return** under a customer-reported issue card (SPEC-returns "UI"). The caller shows it to
 * `return.manage` on a Completed order; it waits for the order's returnable lines before showing.
 */
export function StartReturnFromIssue({
  orderId,
  issue,
}: {
  orderId: string;
  issue: QualityIssueView;
}) {
  const t = useTranslations();
  const [starting, setStarting] = useState(false);
  const query = useQuery(orpc.returns.forOrder.queryOptions({ input: { orderId } }));
  const data = query.data;
  if (!data?.canStart) return null;
  return (
    <>
      <Button className="btn-outline btn-sm" onPress={() => setStarting(true)}>
        {t("returns.start.open")}
      </Button>
      {starting && (
        <StartReturnDialog
          orderId={orderId}
          lines={data.lines}
          issue={issue}
          isOpen
          onOpenChange={(open) => {
            if (!open) setStarting(false);
          }}
        />
      )}
    </>
  );
}
