"use client";

import { useQuery } from "@tanstack/react-query";
import type { OrderCombined } from "@woolrus/contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { SharedPackages } from "./shared-packages";

/**
 * A member's Shipping tab (SPEC-combined-orders "UI"): its boxes and labels are the lead's, shown
 * read-only with a link to the lead, where they are worked on.
 */
export function MemberShipping({ combined }: { combined: NonNullable<OrderCombined> }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const group = useQuery(orpc.combine.get.queryOptions({ input: { groupId: combined.groupId } }));
  const leadNumber = combined.numbers[0] ?? "";

  return (
    <div className="space-y-4">
      <div role="status" className="alert">
        <span className="grow">{t("combined.memberShipping", { number: leadNumber })}</span>
        <Link href={`/orders/${combined.leadOrderId}?tab=shipping`} className="btn btn-sm">
          {t("combined.openLead", { number: leadNumber })}
        </Link>
      </div>
      {group.isPending && <p>{t("common.loading")}</p>}
      {group.error && (
        <p role="alert" className="alert alert-error">
          {errorMessage(group.error)}
        </p>
      )}
      {group.data && <SharedPackages packages={group.data.packages} leadNumber={leadNumber} />}
    </div>
  );
}
