"use client";

import type { PickLine, PickLinePart, PickStatus } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { Button as AriaButton } from "react-aria-components";
import { Button } from "@/components/ui/fields";

// One line's card on the pick screen (SPEC-picking "UI", FR-PICK-02).

export const isDone = (status: PickStatus) => status === "PICKED" || status === "SUBSTITUTED";

/** True for a second after `at`: long enough to see which card a scan counted on. */
function useFlash(at: number | null) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (at === null) return;
    setOn(true);
    const timer = setTimeout(() => setOn(false), 1000);
    return () => clearTimeout(timer);
  }, [at]);
  return on;
}

/** Which order each unit of a combined order's line is for (SPEC-combined-orders "Picking"). */
export function OrderChips({ parts }: { parts: PickLinePart[] }) {
  const t = useTranslations();
  return (
    <ul className="flex flex-wrap gap-1" aria-label={t("pick.orderChips")}>
      {parts.map((part) => (
        <li
          key={part.itemId}
          className={`badge ${isDone(part.pickStatus) ? "badge-success" : "badge-neutral"}`}
          data-testid="order-chip"
        >
          {t("pick.orderChip", { number: part.number, quantity: part.quantity })}
        </li>
      ))}
    </ul>
  );
}

const statusIcon: Record<PickStatus, string> = {
  PENDING: "○",
  PICKED: "✓",
  OUT_OF_STOCK: "⚠",
  SUBSTITUTED: "⇄",
};

const statusTone: Record<PickStatus, string> = {
  PENDING: "border-base-300",
  PICKED: "border-success bg-success/10",
  OUT_OF_STOCK: "border-error bg-error/10",
  SUBSTITUTED: "border-info bg-info/10",
};

export function PickCard({
  line,
  disabled,
  flash,
  onWrite,
  menu,
}: {
  line: PickLine;
  disabled: boolean;
  /** When a scan last counted on this card. */
  flash: number | null;
  onWrite: (quantity: number) => void;
  /** Out of Stock and Substituted; absent while the viewer can't pick. */
  menu: ReactNode;
}) {
  const t = useTranslations();
  const flashing = useFlash(flash);
  const done = isDone(line.pickStatus);
  const partial = line.pickStatus === "PENDING" && line.pickedQuantity > 0;
  const statusText = partial ? t("pick.partial") : t(`order.pickStatus.${line.pickStatus}`);

  return (
    <li
      className={`rounded-box border-2 bg-base-100 shadow-sm transition-shadow ${statusTone[line.pickStatus]} ${flashing ? "ring-4 ring-success" : ""}`}
      data-testid="pick-card"
      data-flash={flashing || undefined}
    >
      <AriaButton
        // A tap counts one unit, as packing does (#335); − takes one back, so a stray tap on a
        // finished card can't undo the line.
        isDisabled={disabled || done}
        onPress={() => onWrite(line.pickedQuantity + 1)}
        className="flex min-h-40 w-full cursor-pointer items-start gap-4 rounded-box p-4 text-start outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed"
      >
        {line.imageUrl ? (
          // Store images come from the shop's own domain; next/image would need it configured.
          // biome-ignore lint/performance/noImgElement: see above
          <img src={line.imageUrl} alt="" className="size-24 shrink-0 rounded-box object-cover" />
        ) : (
          <div className="size-24 shrink-0 rounded-box bg-base-200" aria-hidden="true" />
        )}
        <div className="min-w-0 grow space-y-1">
          <div className="text-xl font-bold">{line.name}</div>
          {line.sku && <div className="text-sm">{t("pick.sku", { sku: line.sku })}</div>}
          {line.attributes.length > 0 && (
            // Size, pack and checkout options, as the store names them (store data, not UI text).
            <dl className="space-y-0.5 text-sm">
              {line.attributes.map((a, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: names can repeat; order is fixed
                <div key={i}>
                  <dt className="inline text-base-content/70">{a.name}:</dt>{" "}
                  <dd className="inline font-medium">{a.option}</dd>
                </div>
              ))}
            </dl>
          )}
          {line.binLocation && (
            <div className="badge badge-outline">{t("pick.bin", { bin: line.binLocation })}</div>
          )}
          {line.parts && <OrderChips parts={line.parts} />}
          {line.substitutionNote && <div className="text-sm">{line.substitutionNote}</div>}
        </div>
        <div className="shrink-0 text-end">
          <div className="text-4xl font-bold tabular-nums">
            {t("pick.count", { picked: line.pickedQuantity, quantity: line.quantity })}
          </div>
          <div className="mt-1 font-semibold" data-testid="pick-status">
            <span aria-hidden="true">{partial ? "◐" : statusIcon[line.pickStatus]}</span>{" "}
            {statusText}
          </div>
        </div>
      </AriaButton>
      {(line.quantity > 1 || !disabled) && (
        <div className="flex justify-end gap-2 border-t border-base-300 p-2">
          {menu}
          <Button
            className="btn-outline btn-lg min-w-20 text-2xl"
            aria-label={t("pick.oneFewer", { name: line.name })}
            isDisabled={disabled || line.pickedQuantity === 0}
            onPress={() => onWrite(line.pickedQuantity - 1)}
          >
            −
          </Button>
          {line.quantity > 1 && (
            <Button
              className="btn-outline btn-lg"
              aria-label={t("pick.pickAllOf", { name: line.name })}
              isDisabled={disabled || done}
              onPress={() => onWrite(line.quantity)}
            >
              {t("pick.pickAll", { count: line.quantity - line.pickedQuantity })}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
