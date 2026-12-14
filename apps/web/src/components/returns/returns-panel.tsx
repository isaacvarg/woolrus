"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/fields";
import { orpc } from "@/lib/orpc";
import { ReturnStatusBadge } from "./return-status";
import { StartReturnDialog } from "./start-return-dialog";

/**
 * The order's Returns panel (SPEC-returns "Reads"): its returns with their status, and **Start
 * return** on a Completed order for those who may. Shows nothing for an order with no returns that
 * can't take one, so open orders aren't cluttered.
 */
export function ReturnsPanel({ orderId, canManage }: { orderId: string; canManage: boolean }) {
  const t = useTranslations();
  const format = useFormatter();
  const [starting, setStarting] = useState(false);
  const query = useQuery(orpc.returns.forOrder.queryOptions({ input: { orderId } }));
  const data = query.data;
  if (!data) return null;
  const mayStart = canManage && data.canStart;
  if (data.returns.length === 0 && !mayStart) return null;

  return (
    <section aria-labelledby="returns-heading" className="space-y-3" data-testid="returns-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="returns-heading" className="text-lg font-semibold">
          {t("returns.panel.title")}
        </h2>
        {mayStart && (
          <Button className="btn-outline" onPress={() => setStarting(true)}>
            {t("returns.start.open")}
          </Button>
        )}
      </div>
      {data.returns.length === 0 ? (
        <p className="opacity-70">{t("returns.panel.empty")}</p>
      ) : (
        <ul className="divide-y divide-base-300 rounded-box border border-base-300">
          {data.returns.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-3">
              <Link href={`/returns/${row.id}`} className="link font-mono font-semibold">
                {row.rmaNumber}
              </Link>
              <ReturnStatusBadge status={row.status} />
              <span>{t("returns.panel.units", { count: row.units })}</span>
              <span className="text-sm opacity-70">
                {t(row.prepaidLabel ? "returns.shipping.we" : "returns.shipping.customer")}
              </span>
              <span className="ms-auto text-sm opacity-70">
                {format.dateTime(row.createdAt, { dateStyle: "medium" })}
              </span>
            </li>
          ))}
        </ul>
      )}
      {starting && (
        <StartReturnDialog
          orderId={orderId}
          lines={data.lines}
          isOpen
          onOpenChange={(open) => {
            if (!open) setStarting(false);
          }}
        />
      )}
    </section>
  );
}
