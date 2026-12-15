"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RECEIVABLE_RETURN_STATUSES, type ReturnView } from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NoteComposer } from "@/components/notes/note-composer";
import { NoteList } from "@/components/notes/note-list";
import {
  isSplitRow,
  joinRow,
  ReceiveRow,
  type ReceiveRowState,
  splitRow,
} from "@/components/returns/receive-row";
import { ReturnStatusBadge } from "@/components/returns/return-status";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

const rowsOf = (view: ReturnView): ReceiveRowState[] =>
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
  const [rows, setRows] = useState<ReceiveRowState[]>(() => rowsOf(view));
  const [missing, setMissing] = useState(false);

  const update = (key: string, change: Partial<ReceiveRowState>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));

  const split = (key: string) => setRows((current) => splitRow(current, key));
  const join = (key: string) => setRows((current) => joinRow(current, key));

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
        {rows.map((row) => (
          <ReceiveRow
            key={row.key}
            row={row}
            isSplit={isSplitRow(rows, row)}
            onChange={(change) => update(row.key, change)}
            onSplit={() => split(row.key)}
            onJoin={() => join(row.key)}
          />
        ))}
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
