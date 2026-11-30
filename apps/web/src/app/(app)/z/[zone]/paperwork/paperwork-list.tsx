"use client";

import { useQuery } from "@tanstack/react-query";
import type { PaperworkRow, PaperworkTab } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { type Key, Tab, TabList, Tabs } from "react-aria-components";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

const OZ_PER_LB = 16;

const tabClass = ({ isSelected }: { isSelected: boolean }) =>
  `tab min-h-12 px-5 text-base outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-primary ${isSelected ? "tab-active font-semibold" : ""}`;

/**
 * Freight orders whose placards or invoice wait to print, and a Printed tab for reprints. The
 * buttons open the print pages in a new tab, which print once loaded and record the print. Print
 * together gives one Print paperwork button; otherwise Print placards and Print invoice.
 */
export function PaperworkList({ zoneId }: { zoneId: string }) {
  const t = useTranslations("paperwork");
  const errorMessage = useErrorMessage();
  const [tab, setTab] = useState<PaperworkTab>("pending");
  const list = useQuery(orpc.freightPaperwork.list.queryOptions({ input: { zoneId, tab } }));

  return (
    <Tabs selectedKey={tab} onSelectionChange={(key: Key) => setTab(key as PaperworkTab)}>
      <TabList aria-label={t("tabs")} className="tabs tabs-border">
        <Tab id="pending" className={tabClass}>
          {t("pending")}
        </Tab>
        <Tab id="printed" className={tabClass}>
          {t("printed")}
        </Tab>
      </TabList>
      <div className="mt-4">
        {list.error ? (
          <p role="alert" className="alert alert-error">
            {errorMessage(list.error)}
          </p>
        ) : !list.data ? (
          <p>{t("loading")}</p>
        ) : list.data.rows.length === 0 ? (
          <p className="opacity-70">{tab === "pending" ? t("emptyPending") : t("emptyPrinted")}</p>
        ) : (
          <ul className="space-y-3">
            {list.data.rows.map((row) => (
              <PaperworkItem key={row.orderId} row={row} together={list.data.printTogether} />
            ))}
          </ul>
        )}
      </div>
    </Tabs>
  );
}

function PaperworkItem({ row, together }: { row: PaperworkRow; together: boolean }) {
  const t = useTranslations("paperwork");
  const format = useFormatter();
  const placardsPrinted = row.pallets.filter((p) => p.placardPrintedAt !== null).length;
  const place = [row.city, row.state].filter(Boolean).join(", ");
  const placards = `/print/orders/${row.orderId}/placards?print=1`;

  return (
    <li className="card card-border bg-base-100" data-testid="paperwork-row">
      <div className="card-body flex-row flex-wrap items-center gap-4">
        <div className="grow space-y-1">
          <p className="text-lg font-bold">
            <Link href={`/orders/${row.orderId}`} className="link">
              {t("orderNumber", { number: row.number })}
            </Link>{" "}
            <span className="font-normal">
              {row.customerName}
              {row.company && ` · ${row.company}`}
              {place && ` · ${place}`}
            </span>
          </p>
          <ul className="text-sm">
            {row.pallets.map((p) => (
              <li key={p.id}>
                {t("pallet", {
                  position: p.position,
                  count: row.pallets.length,
                  length: p.lengthIn ?? 0,
                  width: p.widthIn ?? 0,
                  height: p.heightIn ?? 0,
                  weight: format.number((p.weightOz ?? 0) / OZ_PER_LB, {
                    maximumFractionDigits: 1,
                  }),
                })}
              </li>
            ))}
          </ul>
          <p className="text-sm opacity-70" data-testid="paperwork-status">
            {t("placardsPrinted", { printed: placardsPrinted, count: row.pallets.length })}
            {" · "}
            {row.invoicePrintedAt ? t("invoicePrinted") : t("invoiceWaiting")}
            {row.lastPrintedAt &&
              ` · ${t("lastPrinted", {
                at: format.dateTime(row.lastPrintedAt, { dateStyle: "medium", timeStyle: "short" }),
                name: row.printedBy ?? "—",
              })}`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {together ? (
            <a
              href={`${placards}&invoice=1`}
              target="_blank"
              rel="noopener"
              className="btn btn-primary"
            >
              {t("printPaperwork")}
            </a>
          ) : (
            <>
              <a href={placards} target="_blank" rel="noopener" className="btn btn-primary">
                {t("printPlacards")}
              </a>
              <a
                href={`/print/orders/${row.orderId}/invoice?print=1&record=1`}
                target="_blank"
                rel="noopener"
                className="btn btn-outline"
              >
                {t("printInvoice")}
              </a>
            </>
          )}
        </div>
      </div>
    </li>
  );
}
