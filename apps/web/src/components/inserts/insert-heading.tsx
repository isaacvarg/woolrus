"use client";

import type { OrderLineInsert } from "@woolrus/contracts";
import { useTranslations } from "next-intl";

/**
 * The row above an insert's lines in an order's line table (SPEC-inserts "UI"): "Added by Autumn
 * samples" for a rule's, or "Added by Isaac: VIP customer" for one added by hand. Pick, pack and QA
 * never show it.
 */
export function InsertHeading({ insert, colSpan }: { insert: OrderLineInsert; colSpan: number }) {
  const t = useTranslations();
  const label =
    insert.ruleId !== null
      ? t("order.addedByRule", { rule: insert.ruleName ?? "" })
      : insert.insertedBy
        ? t("order.addedByPerson", { name: insert.insertedBy.name, reason: insert.reason ?? "" })
        : t("order.addedByHand", { reason: insert.reason ?? "" });
  return (
    <tr data-testid="insert-group" className="bg-base-200">
      <th colSpan={colSpan} scope="rowgroup" className="text-sm font-semibold">
        {label}
      </th>
    </tr>
  );
}
