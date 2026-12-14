"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ReturnItemCondition as Conditions,
  defaultRestock,
  RECEIVABLE_RETURN_STATUSES,
  RETURN_LOT_MAX,
  type ReturnItemCondition,
  type ReturnView,
} from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";
import { NoteComposer } from "@/components/notes/note-composer";
import { NoteList } from "@/components/notes/note-list";
import { ReturnStatusBadge } from "@/components/returns/return-status";
import { Button, Switch, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

/** One row on the screen: some units of an order line in one condition. */
type Row = {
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

const rowsOf = (view: ReturnView): Row[] =>
  view.lines.map((line) => {
    const prefill = line.lotTracked && !line.lotCode ? line.packedLotCode : null;
    return {
      key: line.id,
      orderItemId: line.orderItemId,
      name: line.name,
      sku: line.sku,
      quantity: line.quantity,
      condition: line.condition,
      restock: line.restock,
      lotTracked: line.lotTracked,
      lotCode: line.lotCode ?? prefill ?? "",
      lotPrefilled: prefill !== null,
    };
  });

/**
 * The receive screen (SPEC-returns "UI", tablet first): the expected lines, a condition and a
 * restock switch per row, a lot for lot-tracked lines, and notes with photos on the return. A row
 * splits when its units differ. **Save** logs the parcel; **Done** finishes the inspection.
 */
export function ReceiveScreen({ id, canWriteCustomer }: { id: string; canWriteCustomer: boolean }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const query = useQuery(orpc.returns.get.queryOptions({ input: { returnId: id } }));

  if (query.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(query.error)}
      </p>
    );
  }
  const view = query.data;
  if (!view) return <p>{t("common.loading")}</p>;

  return (
    <section className="mx-auto max-w-3xl space-y-6">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-2xl font-bold">{view.rmaNumber}</h1>
          <ReturnStatusBadge status={view.status} />
        </div>
        <p>
          {t("returns.page.order", { number: view.orderNumber })} · {view.customerName}
        </p>
      </header>
      {RECEIVABLE_RETURN_STATUSES.includes(view.status) ? (
        <ReceiveForm view={view} />
      ) : (
        <div className="space-y-2">
          <p role="status">{t("returns.receive.notWaiting")}</p>
          <Link href={`/returns/${view.id}`} className="link">
            {t("returns.receive.toReturn")}
          </Link>
        </div>
      )}
      <section aria-labelledby="return-notes" className="space-y-3">
        <h2 id="return-notes" className="text-lg font-semibold">
          {t("returns.receive.notes")}
        </h2>
        <NoteList orderId={view.orderId} canWriteCustomer={canWriteCustomer} returnId={view.id} />
        <NoteComposer
          orderId={view.orderId}
          canWriteCustomer={canWriteCustomer}
          initialTarget={{ kind: "return", id: view.id }}
        />
      </section>
    </section>
  );
}

function ReceiveForm({ view }: { view: ReturnView }) {
  const t = useTranslations();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<Row[]>(() => rowsOf(view));
  const [missing, setMissing] = useState(false);

  const update = (key: string, change: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));

  /** Takes one unit off a row into a new row of its own, just after it. */
  const split = (key: string) =>
    setRows((current) =>
      current.flatMap((row) =>
        row.key === key && row.quantity > 1
          ? [
              { ...row, quantity: row.quantity - 1 },
              { ...row, key: randomUUID(), quantity: 1, condition: null, restock: false },
            ]
          : [row],
      ),
    );

  /** Gives a split row's units back to the first row of its line. */
  const join = (key: string) =>
    setRows((current) => {
      const gone = current.find((row) => row.key === key);
      if (!gone) return current;
      const first = current.find((row) => row.orderItemId === gone.orderItemId && row !== gone);
      if (!first) return current;
      return current
        .filter((row) => row !== gone)
        .map((row) => (row === first ? { ...row, quantity: row.quantity + gone.quantity } : row));
    });

  const receive = useMutation(
    orpc.returns.receive.mutationOptions({
      onSuccess: async (saved, { done }) => {
        queryClient.setQueryData(
          orpc.returns.get.queryKey({ input: { returnId: saved.id } }),
          saved,
        );
        await queryClient.invalidateQueries({ queryKey: orpc.returns.key() });
        if (done) {
          toast.success(t("returns.receive.inspected"));
          router.push(`/returns/${saved.id}`);
        } else {
          setRows(rowsOf(saved));
          toast.success(t("returns.receive.saved"));
        }
      },
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );

  const submit = (done: boolean) => {
    const unset = rows.some((row) => row.condition === null);
    setMissing(done && unset);
    if (done && unset) return;
    receive.mutate({
      returnId: view.id,
      done,
      // A fresh key per press: each is its own save, and the form holds what was sent.
      idempotencyKey: randomUUID(),
      lines: rows.map((row) => ({
        orderItemId: row.orderItemId,
        quantity: row.quantity,
        condition: row.condition,
        restock: row.condition === null ? false : row.restock,
        lotCode: row.lotTracked ? row.lotCode.trim() : undefined,
      })),
    });
  };

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">{t("returns.receive.expected")}</h2>
      <ol className="space-y-3">
        {rows.map((row) => {
          const isSplit = rows.find((other) => other.orderItemId === row.orderItemId) !== row;
          return (
            <ReceiveRow
              key={row.key}
              row={row}
              isSplit={isSplit}
              onChange={(change) => update(row.key, change)}
              onSplit={() => split(row.key)}
              onJoin={() => join(row.key)}
            />
          );
        })}
      </ol>
      {missing && (
        <p role="alert" className="text-error">
          {t("errors.returns.conditionMissing")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button
          className="btn-outline min-h-12"
          isPending={receive.isPending && !receive.variables?.done}
          isDisabled={receive.isPending}
          onPress={() => submit(false)}
        >
          {t("returns.receive.save")}
        </Button>
        <Button
          className="btn-primary min-h-12"
          isPending={receive.isPending && receive.variables?.done === true}
          isDisabled={receive.isPending}
          onPress={() => submit(true)}
        >
          {t("returns.receive.done")}
        </Button>
      </div>
    </div>
  );
}

function ReceiveRow({
  row,
  isSplit,
  onChange,
  onSplit,
  onJoin,
}: {
  row: Row;
  isSplit: boolean;
  onChange: (change: Partial<Row>) => void;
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
