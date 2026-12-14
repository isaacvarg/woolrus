"use client";

import { useTranslations } from "next-intl";

/**
 * An order line's quantity for the items table: the ordered quantity, or, once units are voided,
 * the ordered quantity struck through, what is left to ship, and how many are voided. Units on the
 * order's returns show under it (SPEC-returns "Reads").
 */
export function LineQuantity({
  ordered,
  active,
  returned = 0,
}: {
  ordered: number;
  active: number;
  returned?: number;
}) {
  const t = useTranslations();
  const voided = ordered - active;
  const returnedNote = returned > 0 && (
    <span data-testid="line-quantity-returned" className="block text-sm text-info">
      {t("order.qtyReturned", { count: returned })}
    </span>
  );
  if (voided <= 0) {
    return (
      <span data-testid="line-quantity" className="tabular-nums">
        {ordered}
        {returnedNote}
      </span>
    );
  }
  return (
    <span data-testid="line-quantity" className="tabular-nums">
      <span className="sr-only">{t("order.qtySpoken", { ordered, voided, active })}</span>
      <span aria-hidden="true" className="inline-flex flex-col items-end">
        <span>
          <s className="opacity-60">{ordered}</s>{" "}
          <span data-testid="line-quantity-active" className="font-semibold">
            {active}
          </span>
        </span>
        <span data-testid="line-quantity-voided" className="text-sm text-error">
          {t("order.qtyVoided", { count: voided })}
        </span>
      </span>
      {returnedNote}
    </span>
  );
}
