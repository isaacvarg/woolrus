"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { IssueRow, QualityIssueSeverity, QualityIssueType } from "@woolrus/contracts";
import { CircleAlert, Minus, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";
import { Input, Label, SearchField, Tab, TabList, Tabs } from "react-aria-components";
import { ExportCsvLink } from "@/components/export-csv-link";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { IssueDrawer } from "./issue-drawer";

const SEARCH_DEBOUNCE_MS = 250;
const tabClass = ({ isSelected }: { isSelected: boolean }) =>
  `tab cursor-pointer outline-none ${isSelected ? "tab-active" : ""}`;

export type IssuesTab = "open" | "resolved" | "all";

const severities: QualityIssueSeverity[] = ["CRITICAL", "MAJOR", "MINOR"];
const types: QualityIssueType[] = [
  "WRONG_ITEM",
  "DAMAGED_ITEM",
  "MISSING_ITEM",
  "WRONG_QUANTITY",
  "PACKAGING_DAMAGE",
  "LABELING_ERROR",
  "WRONG_BOX_SIZE",
  "OTHER",
];

/** An icon beside the word, so severity never rests on colour alone. */
const severityMark = {
  MINOR: { icon: Minus, color: "opacity-60" },
  MAJOR: { icon: CircleAlert, color: "text-warning" },
  CRITICAL: { icon: TriangleAlert, color: "text-error" },
} as const;

/**
 * Opens on the Open tab. Another tab and the open issue live in `?tab=` and `?issue=`, so a reload
 * or a link keeps them.
 */
export function IssuesManager({
  canResolve,
  canDelete,
  canExport,
  canWriteCustomer,
  userId,
  initialTab,
  initialIssueId,
}: {
  canResolve: boolean;
  canDelete: boolean;
  canExport: boolean;
  canWriteCustomer: boolean;
  userId: string | null;
  initialTab: IssuesTab;
  initialIssueId: string | null;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const ids = { severity: useId(), type: useId() };
  const [tab, setTab] = useState<IssuesTab>(initialTab);
  const [severity, setSeverity] = useState<QualityIssueSeverity | "">("");
  const [type, setType] = useState<QualityIssueType | "">("");
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(initialIssueId);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const setParam = (name: string, value: string | null) => {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
    window.history.replaceState(null, "", url);
  };

  const list = useInfiniteQuery(
    orpc.issues.list.infiniteOptions({
      input: (cursor: string | undefined) => ({
        status: tab,
        severity: severity || undefined,
        type: type || undefined,
        search: search || undefined,
        cursor,
      }),
      initialPageParam: undefined,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
  );
  const openCount = useQuery(orpc.issues.counts.queryOptions()).data?.open;
  // Every row of the Open tab has the same status, so it names who is responsible instead.
  const showStatus = tab !== "open";
  const rows = list.data?.pages.flatMap((p) => p.rows) ?? [];

  return (
    <div className="space-y-4">
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => {
          setTab(key as IssuesTab);
          setParam("tab", key === "open" ? null : String(key));
        }}
      >
        <TabList className="tabs tabs-border" aria-label={t("issues.page.title")}>
          {(["open", "resolved", "all"] as const).map((id) => (
            <Tab key={id} id={id} className={tabClass}>
              {t(`issues.page.${id}`)}
              {id === "open" && openCount !== undefined && ` (${format.number(openCount)})`}
            </Tab>
          ))}
        </TabList>
      </Tabs>

      <div className="flex flex-wrap items-center gap-3">
        <SearchField
          value={typed}
          onChange={setTyped}
          className="fieldset grow sm:max-w-sm"
          aria-label={t("issues.page.search")}
        >
          <Label className="sr-only">{t("issues.page.search")}</Label>
          <Input className="input w-full" placeholder={t("issues.page.search")} />
        </SearchField>
        {/* Native on purpose: tablets open their own large picker. */}
        <select
          id={ids.severity}
          aria-label={t("issues.page.severity")}
          className="select sm:w-44"
          value={severity}
          onChange={(event) => setSeverity(event.target.value as QualityIssueSeverity | "")}
        >
          <option value="">{t("issues.page.anySeverity")}</option>
          {severities.map((id) => (
            <option key={id} value={id}>
              {t(`issues.severities.${id}`)}
            </option>
          ))}
        </select>
        <select
          id={ids.type}
          aria-label={t("issues.page.type")}
          className="select sm:w-44"
          value={type}
          onChange={(event) => setType(event.target.value as QualityIssueType | "")}
        >
          <option value="">{t("issues.page.anyType")}</option>
          {types.map((id) => (
            <option key={id} value={id}>
              {t(`issues.types.${id}`)}
            </option>
          ))}
        </select>
        {canExport && (
          <div className="ms-auto">
            <ExportCsvLink
              path="/api/issues/export.csv"
              params={{ status: tab, severity, type, search }}
            />
          </div>
        )}
      </div>

      {list.isPending && <p>{t("common.loading")}</p>}
      {list.error && <p className="text-error">{errorMessage(list.error)}</p>}
      {list.data && rows.length === 0 && <p>{t("issues.page.empty")}</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="table max-sm:[&_:is(td,th)]:px-2" aria-label={t("issues.page.title")}>
            <thead>
              <tr>
                <th>{t("issues.page.severity")}</th>
                <th>{t("issues.page.type")}</th>
                <th className="hidden md:table-cell">{t("issues.page.description")}</th>
                <th className="hidden sm:table-cell">{t("issues.page.order")}</th>
                {showStatus ? (
                  <th className="hidden sm:table-cell">{t("issues.statusLabel")}</th>
                ) : (
                  <th className="hidden lg:table-cell">{t("issues.responsibleLabel")}</th>
                )}
                <th>{t("issues.page.age")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <IssueTableRow
                  key={row.id}
                  row={row}
                  showStatus={showStatus}
                  onOpen={() => {
                    setOpenId(row.id);
                    setParam("issue", row.id);
                  }}
                />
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
          {t("issues.page.loadMore")}
        </Button>
      )}

      {openId && (
        <IssueDrawer
          issueId={openId}
          canResolve={canResolve}
          canDelete={canDelete}
          canWriteCustomer={canWriteCustomer}
          userId={userId}
          onClose={() => {
            setOpenId(null);
            setParam("issue", null);
          }}
        />
      )}
    </div>
  );
}

function IssueTableRow({
  row,
  showStatus,
  onOpen,
}: {
  row: IssueRow;
  showStatus: boolean;
  onOpen: () => void;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const critical = row.severity === "CRITICAL" && row.status === "OPEN";
  const { icon: SeverityIcon, color } = severityMark[row.severity];
  return (
    <tr
      data-testid="issue-row"
      data-critical={critical || undefined}
      className={`h-16 cursor-pointer ${critical ? "bg-error/10 hover:bg-error/20" : "hover:bg-base-200"}`}
      // The whole row is a tap target on tablets; the type button is the accessible one.
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("a, button")) onOpen();
      }}
    >
      <td className="whitespace-nowrap">
        <span className={`flex items-center gap-2 ${critical ? "font-semibold" : ""}`}>
          <SeverityIcon aria-hidden="true" className={`size-4 shrink-0 ${color}`} />
          {t(`issues.severities.${row.severity}`)}
        </span>
      </td>
      <td className="sm:whitespace-nowrap">
        <Button
          className="btn-link p-0 text-left text-base-content no-underline hover:underline"
          onPress={onOpen}
        >
          {t(`issues.types.${row.type}`)}
        </Button>
      </td>
      <td className="hidden w-full max-w-0 truncate text-base-content/70 md:table-cell">
        {row.description}
      </td>
      <td className="hidden whitespace-nowrap sm:table-cell">
        <Link href={`/orders/${row.orderId}`} className="link">
          #{row.orderNumber}
        </Link>
      </td>
      {showStatus ? (
        <td className="hidden whitespace-nowrap sm:table-cell">
          {t(`issues.statuses.${row.status}`)}
        </td>
      ) : (
        <td className="hidden whitespace-nowrap lg:table-cell">{row.responsible?.name ?? "—"}</td>
      )}
      <td className="whitespace-nowrap">
        <time
          dateTime={row.createdAt.toISOString()}
          title={format.dateTime(row.createdAt, { dateStyle: "medium", timeStyle: "short" })}
        >
          {format.relativeTime(row.createdAt, { now: new Date(), style: "short" })}
        </time>
      </td>
    </tr>
  );
}
