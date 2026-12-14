"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrderReturns, ReturnableLine } from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  isSplitRow,
  joinRow,
  ReceiveRow,
  type ReceiveRowState,
  splitRow,
} from "@/components/returns/receive-row";
import { Button, NumberField, TextAreaField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

/** The units of a line that came back, as one row still to look at. */
const rowOf = (line: ReturnableLine, quantity: number): ReceiveRowState => ({
  key: randomUUID(),
  orderItemId: line.orderItemId,
  name: line.name,
  sku: line.sku,
  quantity,
  condition: null,
  restock: false,
  lotTracked: line.lotTracked,
  lotCode: line.lotTracked ? (line.packedLotCode ?? "") : "",
  lotPrefilled: line.lotTracked && line.packedLotCode !== null,
});

/**
 * A parcel that came without an RMA number (SPEC-returns "UI"): the receiver picks the order's
 * lines and how many of each came back, then records each unit's condition, restock and lot as on
 * the receive screen. **Done** creates the return as Unannounced, for an admin to settle.
 */
export function UnannouncedScreen({ orderId }: { orderId: string }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const query = useQuery(orpc.returns.forOrder.queryOptions({ input: { orderId } }));

  if (query.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(query.error)}
      </p>
    );
  }
  const order = query.data;
  if (!order) return <p>{t("common.loading")}</p>;

  return (
    <section className="mx-auto max-w-3xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t("returns.unannounced.title")}</h1>
        <p>
          {t("returns.page.order", { number: order.orderNumber })} · {order.customerName}
        </p>
      </header>
      {order.canStart ? (
        <UnannouncedForm orderId={orderId} order={order} />
      ) : (
        <p role="alert" className="alert alert-error">
          {t("errors.returns.orderNotCompleted")}
        </p>
      )}
    </section>
  );
}

function UnannouncedForm({ orderId, order }: { orderId: string; order: OrderReturns }) {
  const t = useTranslations();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const returnable = order.lines.filter((line) => line.returnableQuantity > 0);
  const [rows, setRows] = useState<ReceiveRowState[]>([]);
  const [note, setNote] = useState("");
  const [missing, setMissing] = useState(false);
  // One key per screen: a double press or a retry after a lost response creates one return.
  const [idempotencyKey] = useState(() => randomUUID());

  const cameBack = (orderItemId: string) =>
    rows.filter((row) => row.orderItemId === orderItemId).reduce((n, row) => n + row.quantity, 0);

  /** A new count for a line starts its units over as one row, keeping the line's place. */
  const setCount = (line: ReturnableLine, quantity: number) =>
    setRows((current) => {
      const others = current.filter((row) => row.orderItemId !== line.orderItemId);
      if (quantity <= 0) return others;
      const place = returnable.map((l) => l.orderItemId);
      return [...others, rowOf(line, quantity)].sort(
        (a, b) => place.indexOf(a.orderItemId) - place.indexOf(b.orderItemId),
      );
    });

  const update = (key: string, change: Partial<ReceiveRowState>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));

  const receive = useMutation(
    orpc.returns.receiveUnannounced.mutationOptions({
      onSuccess: async (view) => {
        queryClient.setQueryData(orpc.returns.get.queryKey({ input: { returnId: view.id } }), view);
        await queryClient.invalidateQueries({ queryKey: orpc.returns.key() });
        toast.success(t("returns.unannounced.created", { rma: view.rmaNumber }));
        router.push(`/returns/${view.id}`);
      },
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );

  const submit = () => {
    // Every unit is looked at before the return exists.
    const lines = rows.flatMap((row) =>
      row.condition
        ? [
            {
              orderItemId: row.orderItemId,
              quantity: row.quantity,
              condition: row.condition,
              restock: row.restock,
              lotCode: row.lotTracked ? row.lotCode.trim() : undefined,
            },
          ]
        : [],
    );
    const unset = lines.length < rows.length;
    setMissing(unset);
    if (unset || lines.length === 0) return;
    receive.mutate({ orderId, idempotencyKey, note: note.trim() || undefined, lines });
  };

  if (returnable.length === 0) {
    return (
      <div className="space-y-2">
        <p role="status">{t("returns.start.nothingReturnable")}</p>
        <Link href="/returns" className="link">
          {t("returns.unannounced.back")}
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <fieldset className="space-y-2">
        <legend className="text-lg font-semibold">{t("returns.unannounced.lines")}</legend>
        {returnable.map((line) => (
          <div key={line.orderItemId} data-testid="unannounced-line">
            <NumberField
              label={line.name}
              description={t("returns.start.returnable", { count: line.returnableQuantity })}
              minValue={0}
              maxValue={line.returnableQuantity}
              step={1}
              value={cameBack(line.orderItemId)}
              onChange={(value) => setCount(line, Number.isNaN(value) ? 0 : value)}
            />
          </div>
        ))}
      </fieldset>

      {rows.length === 0 ? (
        <p className="opacity-70">{t("returns.start.chooseOne")}</p>
      ) : (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">{t("returns.unannounced.inspect")}</h2>
          <ol className="space-y-3">
            {rows.map((row) => (
              <ReceiveRow
                key={row.key}
                row={row}
                isSplit={isSplitRow(rows, row)}
                onChange={(change) => update(row.key, change)}
                onSplit={() => setRows((current) => splitRow(current, row.key))}
                onJoin={() => setRows((current) => joinRow(current, row.key))}
              />
            ))}
          </ol>
        </section>
      )}

      <TextAreaField
        label={t("returns.unannounced.note")}
        description={t("returns.unannounced.noteHint")}
        rows={2}
        maxLength={4000}
        value={note}
        onChange={setNote}
      />

      {missing && (
        <p role="alert" className="text-error">
          {t("errors.returns.conditionMissing")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button
          className="btn-primary min-h-12"
          isPending={receive.isPending}
          isDisabled={rows.length === 0}
          onPress={submit}
        >
          {t("returns.receive.done")}
        </Button>
      </div>
    </div>
  );
}
