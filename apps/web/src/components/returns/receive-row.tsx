"use client";

import {
  ReturnItemCondition as Conditions,
  defaultRestock,
  RETURN_LOT_MAX,
  type ReturnItemCondition,
} from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";
import { Button, Switch, TextField } from "@/components/ui/fields";
import { randomUUID } from "@/lib/uuid";

// One row of a parcel being received (SPEC-returns "UI"): shared by the receive screen and the
// unannounced screen.

/** One row on the screen: some units of an order line in one condition. */
export type ReceiveRowState = {
  key: string;
  orderItemId: string;
  name: string;
  sku: string | null;
  quantity: number;
  condition: ReturnItemCondition | null;
  restock: boolean;
  lotTracked: boolean;
  lotCode: string;
  /** The lot came from the order's packages, not from the receiver. */
  lotPrefilled: boolean;
};

/** Takes one unit off a row into a new row of its own, just after it. */
export const splitRow = (rows: ReceiveRowState[], key: string): ReceiveRowState[] =>
  rows.flatMap((row) =>
    row.key === key && row.quantity > 1
      ? [
          { ...row, quantity: row.quantity - 1 },
          { ...row, key: randomUUID(), quantity: 1, condition: null, restock: false },
        ]
      : [row],
  );

/** Gives a split row's units back to the first row of its line. */
export function joinRow(rows: ReceiveRowState[], key: string): ReceiveRowState[] {
  const gone = rows.find((row) => row.key === key);
  if (!gone) return rows;
  const first = rows.find((row) => row.orderItemId === gone.orderItemId && row !== gone);
  if (!first) return rows;
  return rows
    .filter((row) => row !== gone)
    .map((row) => (row === first ? { ...row, quantity: row.quantity + gone.quantity } : row));
}

/** The row is a later row of its line, so it can be joined back. */
export const isSplitRow = (rows: readonly ReceiveRowState[], row: ReceiveRowState) =>
  rows.find((other) => other.orderItemId === row.orderItemId) !== row;

export function ReceiveRow({
  row,
  isSplit,
  onChange,
  onSplit,
  onJoin,
}: {
  row: ReceiveRowState;
  isSplit: boolean;
  onChange: (change: Partial<ReceiveRowState>) => void;
  onSplit: () => void;
  onJoin: () => void;
}) {
  const t = useTranslations();
  const notReceived = row.condition === "NOT_RECEIVED";
  const title = t("returns.receive.row", { quantity: row.quantity, name: row.name });

  return (
    <li
      className="space-y-3 rounded-box border border-base-300 bg-base-100 p-4 shadow-sm"
      data-testid="receive-row"
      aria-label={title}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-lg font-semibold">{title}</p>
        {row.sku && <p className="text-sm opacity-70">{row.sku}</p>}
      </div>
      <ToggleButtonGroup
        aria-label={t("returns.receive.condition", { name: row.name })}
        selectionMode="single"
        selectedKeys={row.condition ? [row.condition] : []}
        onSelectionChange={(keys) => {
          const [key] = [...keys];
          const condition = (key as ReturnItemCondition | undefined) ?? null;
          // A new condition resets restock to its default; the receiver can change it after.
          onChange({ condition, restock: defaultRestock(condition) });
        }}
        className="grid grid-cols-2 gap-2 sm:grid-cols-4"
      >
        {Conditions.options.map((condition) => (
          <ToggleButton
            key={condition}
            id={condition}
            className={({ isSelected }) =>
              `btn min-h-12 ${isSelected ? "btn-primary" : "btn-outline"}`
            }
          >
            {t(`returns.condition.${condition}`)}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      <Switch
        isSelected={row.restock && !notReceived}
        isDisabled={row.condition === null || notReceived}
        onChange={(restock) => onChange({ restock })}
      >
        {t("returns.receive.restock")}
      </Switch>
      {notReceived && <p className="text-sm opacity-70">{t("returns.receive.notReceivedHint")}</p>}
      {row.lotTracked && (
        <TextField
          label={t("returns.receive.lot")}
          description={
            row.lotPrefilled ? t("returns.receive.lotPrefilled") : t("returns.receive.lotHint")
          }
          value={row.lotCode}
          onChange={(lotCode) => onChange({ lotCode, lotPrefilled: false })}
          maxLength={RETURN_LOT_MAX}
          autoComplete="off"
        />
      )}
      <div className="flex flex-wrap gap-2">
        {row.quantity > 1 && (
          <Button className="btn-ghost min-h-12" onPress={onSplit}>
            {t("returns.receive.split")}
          </Button>
        )}
        {isSplit && (
          <Button className="btn-ghost min-h-12" onPress={onJoin}>
            {t("returns.receive.join")}
          </Button>
        )}
      </div>
    </li>
  );
}
