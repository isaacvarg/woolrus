"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReturnView as Return } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { ReasonDialog } from "@/components/returns/reason-dialog";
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
 * do, its return label. Receiving, refunds and their actions join it as their tickets land.
 */
export function ReturnView({ id, canManage }: { id: string; canManage: boolean }) {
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

  return (
    <section className="mx-auto max-w-4xl space-y-6">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-2xl font-bold">{view.rmaNumber}</h1>
          <ReturnStatusBadge status={view.status} />
          {canManage && CANCELLABLE.has(view.status) && <CancelReturn view={view} />}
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
            </tr>
          </thead>
          <tbody>
            {view.lines.map((line) => (
              <tr key={line.id}>
                <td>{line.name}</td>
                <td className="hidden md:table-cell">{line.sku}</td>
                <td className="text-end tabular-nums">{line.quantity}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {canManage && view.prepaidLabel && <ReturnLabelSection view={view} />}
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
