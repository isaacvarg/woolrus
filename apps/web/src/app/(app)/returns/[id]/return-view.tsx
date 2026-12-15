"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RECEIVABLE_RETURN_STATUSES, type ReturnView as Return } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { NoteComposer } from "@/components/notes/note-composer";
import { NoteList } from "@/components/notes/note-list";
import { EndReturn } from "@/components/returns/end-return";
import { ReasonDialog } from "@/components/returns/reason-dialog";
import { RefundSection, RefundWithoutReturn } from "@/components/returns/refund-section";
import { ReturnLabelSection } from "@/components/returns/return-label-section";
import { ReturnStatusBadge } from "@/components/returns/return-status";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/** A return whose parcel never came may be cancelled (SPEC-returns `rejectReturn`). */
const CANCELLABLE = new Set(["APPROVED", "LABEL_SENT"]);

/**
 * A return (SPEC-returns "Return page"): its status, lines, who pays return shipping and, when we
 * do, its return label; what came back, its refunds and the notes on it.
 */
export function ReturnView({
  id,
  canManage,
  canReceive,
  canWriteCustomer,
}: {
  id: string;
  canManage: boolean;
  canReceive: boolean;
  canWriteCustomer: boolean;
}) {
  const t = useTranslations();
  const format = useFormatter();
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
  const received = view.receivedAt !== null || view.lines.some((line) => line.condition !== null);

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-2xl font-bold">{view.rmaNumber}</h1>
          <ReturnStatusBadge status={view.status} />
          {canManage && <RefundWithoutReturn view={view} />}
          {/* A refund without return that failed leaves cancelling as one way out (with Retry). */}
          {canManage &&
            CANCELLABLE.has(view.status) &&
            view.refunds.every((refund) => refund.status === "FAILED") && (
              <CancelReturn view={view} />
            )}
          {canManage && <EndReturn view={view} />}
          {canReceive &&
            RECEIVABLE_RETURN_STATUSES.includes(view.status) &&
            view.refunds.length === 0 && (
              <Link
                href={`/returns/${view.id}/receive`}
                // Not prefetched: under `next dev` the prefetch made this page reload in a loop.
                prefetch={false}
                className="btn btn-primary min-h-12"
              >
                {t("returns.page.receive")}
              </Link>
            )}
        </div>
        <p>
          <Link href={`/orders/${view.orderId}`} className="link">
            {t("returns.page.order", { number: view.orderNumber })}
          </Link>
          {" · "}
          {view.customerName}
        </p>
      </header>

      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
        <dt className="font-semibold">{t("returns.page.reason")}</dt>
        <dd className="whitespace-pre-line">{view.reason}</dd>
        <dt className="font-semibold">{t("returns.page.shipping")}</dt>
        <dd data-testid="return-shipping">
          {view.prepaidLabel
            ? t("returns.page.wePay", { reason: view.prepaidReason ?? "" })
            : t("returns.shipping.customer")}
        </dd>
        <dt className="font-semibold">{t("returns.page.opened")}</dt>
        <dd>
          {view.createdBy
            ? t("returns.page.openedBy", {
                name: view.createdBy.name,
                at: format.dateTime(view.createdAt, { dateStyle: "medium", timeStyle: "short" }),
              })
            : format.dateTime(view.createdAt, { dateStyle: "medium", timeStyle: "short" })}
        </dd>
        {view.closedReason && (
          <>
            <dt className="font-semibold">{t("returns.page.closedReason")}</dt>
            <dd className="whitespace-pre-line" data-testid="return-closed-reason">
              {view.closedReason}
            </dd>
          </>
        )}
        {view.receivedAt && (
          <>
            <dt className="font-semibold">{t("returns.page.received")}</dt>
            <dd>
              {view.receivedBy
                ? t("returns.page.openedBy", {
                    name: view.receivedBy.name,
                    at: format.dateTime(view.receivedAt, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }),
                  })
                : format.dateTime(view.receivedAt, { dateStyle: "medium", timeStyle: "short" })}
            </dd>
          </>
        )}
      </dl>

      <section aria-labelledby="return-lines" className="space-y-2">
        <h2 id="return-lines" className="text-lg font-semibold">
          {t("returns.page.lines")}
        </h2>
        <table className="table">
          <thead>
            <tr>
              <th>{t("order.line")}</th>
              <th className="hidden md:table-cell">{t("order.sku")}</th>
              <th className="text-end">{t("order.qty")}</th>
              {received && (
                <>
                  <th>{t("returns.page.condition")}</th>
                  <th>{t("returns.page.restock")}</th>
                  <th>{t("returns.page.lot")}</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {view.lines.map((line) => (
              <tr key={line.id} data-testid="return-line">
                <td>{line.name}</td>
                <td className="hidden md:table-cell">{line.sku}</td>
                <td className="text-end tabular-nums">{line.quantity}</td>
                {received && (
                  <>
                    <td>
                      {line.condition
                        ? t(`returns.condition.${line.condition}`)
                        : t("returns.page.noCondition")}
                    </td>
                    <td>
                      {line.restock ? t("returns.page.restockYes") : t("returns.page.restockNo")}
                    </td>
                    <td className="font-mono">{line.lotCode}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <RefundSection view={view} canManage={canManage} />

      {canManage && view.prepaidLabel && <ReturnLabelSection view={view} />}

      <section aria-labelledby="return-notes" className="space-y-3">
        <h2 id="return-notes" className="text-lg font-semibold">
          {t("returns.page.notes")}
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

/** **Cancel return**: asks why, voids the live return label, then rejects the return. */
function CancelReturn({ view }: { view: Return }) {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const cancel = useMutation({
    mutationFn: (reason: string) => client.returns.reject({ returnId: view.id, reason }),
    onSuccess: () => {
      setOpen(false);
      toast.success(t("returns.cancel.done"));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.returns.key() }),
  });
  return (
    <>
      <Button
        className="btn-sm btn-outline btn-error ms-auto"
        onPress={() => {
          cancel.reset();
          setOpen(true);
        }}
      >
        {t("returns.cancel.open")}
      </Button>
      <ReasonDialog
        title={t("returns.cancel.title")}
        body={t("returns.cancel.body")}
        confirm={t("returns.cancel.confirm")}
        keep={t("returns.cancel.keep")}
        isOpen={open}
        onOpenChange={setOpen}
        onConfirm={(reason) => cancel.mutate(reason)}
        isPending={cancel.isPending}
        error={cancel.error}
      />
    </>
  );
}
