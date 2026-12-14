"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import type { ReturnListRow, ReturnListTab } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useNow, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Input, Label, SearchField, Tab, TabList, Tabs } from "react-aria-components";
import { ReturnStatusBadge } from "@/components/returns/return-status";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

const SEARCH_DEBOUNCE_MS = 250;
const tabClass = ({ isSelected }: { isSelected: boolean }) =>
  `tab cursor-pointer outline-none ${isSelected ? "tab-active" : ""}`;

export type ReturnsTab = ReturnListTab;

/** The Returns page's tabs and rows. The tab lives in `?tab=`, so a reload or a link keeps it. */
export function ReturnsList({ tabs, initialTab }: { tabs: ReturnsTab[]; initialTab: ReturnsTab }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [tab, setTab] = useState<ReturnsTab>(initialTab);
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const closed = tab === "closed";

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const list = useInfiniteQuery(
    orpc.returns.list.infiniteOptions({
      input: (cursor: string | undefined) => ({
        tab,
        search: closed && search ? search : undefined,
        cursor,
      }),
      initialPageParam: undefined,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
  );
  const rows = list.data?.pages.flatMap((p) => p.rows) ?? [];

  return (
    <div className="space-y-4">
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => {
          setTab(key as ReturnsTab);
          const url = new URL(window.location.href);
          if (key === "expected") url.searchParams.delete("tab");
          else url.searchParams.set("tab", String(key));
          window.history.replaceState(null, "", url);
        }}
      >
        <TabList className="tabs tabs-border" aria-label={t("returns.list.title")}>
          {tabs.map((name) => (
            <Tab key={name} id={name} className={tabClass}>
              {t(`returns.list.tabs.${name}`)}
            </Tab>
          ))}
        </TabList>
      </Tabs>

      {closed && (
        <SearchField
          value={typed}
          onChange={setTyped}
          className="fieldset sm:max-w-sm"
          aria-label={t("returns.list.search")}
        >
          <Label className="sr-only">{t("returns.list.search")}</Label>
          <Input className="input w-full" placeholder={t("returns.list.search")} />
        </SearchField>
      )}

      {list.isPending && <p>{t("common.loading")}</p>}
      {list.error && <p className="text-error">{errorMessage(list.error)}</p>}
      {list.data && rows.length === 0 && <p>{t(`returns.list.empty.${tab}`)}</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="table" aria-label={t(`returns.list.tabs.${tab}`)}>
            <thead>
              <tr>
                <th>{t("returns.list.rma")}</th>
                <th>{t("returns.list.order")}</th>
                <th>{t("returns.list.items")}</th>
                <th>{t("returns.list.shipping")}</th>
                <th>{closed ? t("returns.list.closed") : t("returns.list.age")}</th>
                <th>{t("returns.list.label")}</th>
                <th>{t("returns.list.status")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <ReturnRow key={row.id} row={row} closed={closed} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.hasNextPage && (
        <Button
          className="btn-outline"
          isPending={list.isFetchingNextPage}
          onPress={() => void list.fetchNextPage()}
        >
          {t("returns.list.loadMore")}
        </Button>
      )}
    </div>
  );
}

function ReturnRow({ row, closed }: { row: ReturnListRow; closed: boolean }) {
  const t = useTranslations();
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const when = closed && row.closedAt ? row.closedAt : row.createdAt;

  return (
    <tr data-testid="return-row">
      <td>
        <Link href={`/returns/${row.id}`} className="link font-semibold">
          {row.rmaNumber}
        </Link>
      </td>
      <td>
        <Link href={`/orders/${row.orderId}`} className="link">
          #{row.orderNumber}
        </Link>
        <div className="text-sm text-base-content/70">{row.customerName}</div>
      </td>
      <td>
        {format.list(
          row.lines.map((line) =>
            t("returns.list.line", { quantity: line.quantity, name: line.name }),
          ),
          { type: "unit" },
        )}
      </td>
      <td>{row.prepaidLabel ? t("returns.list.wePay") : t("returns.list.customerPays")}</td>
      <td>
        {closed ? format.dateTime(when, { dateStyle: "short" }) : format.relativeTime(when, now)}
      </td>
      <td>
        {row.labelState
          ? t(`returns.list.labelState.${row.labelState}`)
          : t("returns.list.noLabel")}
      </td>
      <td>
        <div className="flex flex-wrap gap-1">
          <ReturnStatusBadge status={row.status} />
          {row.refundFailed && (
            <span className="badge badge-error">{t("returns.list.refundFailed")}</span>
          )}
        </div>
      </td>
    </tr>
  );
}
