"use client";

import { useTranslations } from "next-intl";

/**
 * The row above a rule's inserted lines in an order's line table (SPEC-inserts "UI"): "Added by
 * Autumn samples". Pick, pack and QA never show it.
 */
export function InsertHeading({
  insert,
  colSpan,
}: {
  insert: { ruleName: string | null };
  colSpan: number;
}) {
  const t = useTranslations();
  return (
    <tr data-testid="insert-group" className="bg-base-200">
      <th colSpan={colSpan} scope="rowgroup" className="text-sm font-semibold">
        {t("order.addedByRule", { rule: insert.ruleName ?? "" })}
      </th>
    </tr>
  );
}
