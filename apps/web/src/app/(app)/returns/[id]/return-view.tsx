"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { ReturnLabelSection } from "@/components/returns/return-label-section";
import { ReturnStatusBadge } from "@/components/returns/return-status";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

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
        </div>
        <p>
          {t.rich("returns.page.forOrder", {
            customer: view.customerName,
            order: (chunks) => (
              <Link href={`/orders/${view.orderId}`} className="link">
                {chunks}
              </Link>
            ),
            number: view.orderNumber,
          })}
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
