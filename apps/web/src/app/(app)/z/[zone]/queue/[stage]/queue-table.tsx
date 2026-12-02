"use client";

import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueueRow, QueueStage } from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Input, Label, SearchField } from "react-aria-components";
import { CombinedBadge } from "@/components/combined/combined-badge";
import { NoteCount } from "@/components/notes/note-count";
import { RepackButton } from "@/components/shipping/repack-button";
import { ShipButton } from "@/components/shipping/ship-button";
import { useLabelPrint } from "@/components/shipping/use-label-print";
import { Button, Checkbox } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { zonePath } from "@/lib/queues";
import { useReasonText } from "@/lib/reasons";
import { ageParts } from "./age";
import { PendingViewSwitch, usePendingView } from "./pending-view";
import { groupKey, PickGroups, usePickGroups } from "./pick-groups";
import { type BatchOrder, PickTogether } from "./pick-together";
import { SuggestedBatches } from "./suggested-batches";

const SEARCH_DEBOUNCE_MS = 250;
/** The most orders one print covers (`CreateLabelPrintInput`); past it the button is off rather than printing a prefix. */
const MAX_PRINT_ORDERS = 50;

/** Shape and colour together, so severity isn't colour alone. */
const severityIcon = { MINOR: "●", MAJOR: "▲", CRITICAL: "⬣" } as const;
const severityBadge = {
  MINOR: "badge-info",
  MAJOR: "badge-warning",
  CRITICAL: "badge-error",
} as const;

const labelBadge = {
  purchasing: "badge-info",
  failed: "badge-error",
  unknown: "badge-warning",
} as const;

const priorityBadge: Record<number, string> = { 1: "badge-warning", 2: "badge-error" };

export function QueueTable({
  stage,
  zoneId,
  slug,
  lateOnly = false,
  userId,
  canBeginPicking,
  canPack,
  canQa,
  canPrint = false,
  canShip = false,
  canRepack = false,
  canManageGroups = false,
}: {
  stage: QueueStage;
  /** The zone whose queue this is (SPEC-zones "Queues and UI"). */
  zoneId: string;
  /** The queue's URL slug, for the link back from the late-only view. */
  slug: string;
  /** Only the orders past their SLA (`?late=1`, from the dashboard's SLA alert). */
  lateOnly?: boolean;
  userId: string | null;
  canBeginPicking: boolean;
  canPack: boolean;
  canQa: boolean;
  canPrint?: boolean;
  canShip?: boolean;
  canRepack?: boolean;
  /** Admins get a "Set up pick groups" link when there are none. */
  canManageGroups?: boolean;
}) {
  const t = useTranslations();
  const reasonText = useReasonText();
  const format = useFormatter();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchText.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText]);

  const queue = useInfiniteQuery(
    orpc.orders.queue.infiniteOptions({
      input: (cursor: string | undefined) => ({
        stage,
        zoneId,
        search: search || undefined,
        late: lateOnly || undefined,
        cursor,
      }),
      initialPageParam: undefined,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
  );
  const loadedRows = queue.data?.pages.flatMap((page) => page.rows) ?? [];
  const now = Date.now();
  const onHold = stage === "ON_HOLD";
  const showBeginPicking = stage === "PENDING" && canBeginPicking;

  // Suggested batches or pick groups (A2), per device; both hidden while the queue is searched.
  const [view, setView] = usePendingView();
  const showCards = showBeginPicking && search === "";
  const groups = usePickGroups(zoneId, showCards && view === "groups");
  // A group card's body filters the table to its orders, client-side. Switching views, searching,
  // **Select these**, or the group emptying (or going) on a refetch clears it: an empty card can't
  // be tapped, so a filter left on it would strand the picker on "No orders".
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  useEffect(() => {
    if (search !== "") setGroupFilter(null);
  }, [search]);
  const filterCard =
    showCards && view === "groups"
      ? groups.data?.groups.find((card) => groupKey(card) === groupFilter && card.orders.length > 0)
      : undefined;
  const staleFilter = groupFilter !== null && !filterCard && (view !== "groups" || !!groups.data);
  useEffect(() => {
    if (staleFilter) setGroupFilter(null);
  }, [staleFilter]);
  const filterIds = filterCard ? new Set(filterCard.orders.map((o) => o.id)) : null;
  const rows = filterIds ? loadedRows.filter((row) => filterIds.has(row.id)) : loadedRows;
  const showStartPacking = stage === "PACKING" && canPack;
  const showStartQa = stage === "QA" && canQa;
  const showPrint = stage === "READY" && canPrint;
  const showReady = stage === "READY";
  const columns =
    7 +
    (onHold ? 1 : 0) +
    (showBeginPicking ? 2 : 0) +
    (showStartPacking ? 1 : 0) +
    (showStartQa ? 1 : 0) +
    (showPrint ? 1 : 0) +
    (showReady ? 2 : 0);
  // Ticked for Pick together, by id. Rows keep the version they were ticked at: if one changes
  // meanwhile the batch is refused as stale and the panel says so. **Select these** (A1) ticks a
  // suggestion's orders at the versions the card was built from, so entries are `BatchOrder`s.
  const [selected, setSelected] = useState<Map<string, BatchOrder>>(() => new Map());
  const printLabels = useLabelPrint({ onPrinted: () => setSelected(new Map()) });
  // **Select these** and a group's filter can reach orders past the loaded pages (the cards read
  // 500 orders, a page is 50): load pages until every one has a row, so the picker can see it.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = queue;
  const loadedIds = new Set(loadedRows.map((row) => row.id));
  const unloaded = [...selected.keys(), ...(filterIds ?? [])].some((id) => !loadedIds.has(id));
  useEffect(() => {
    if (unloaded && hasNextPage && !isFetchingNextPage) fetchNextPage();
  }, [unloaded, hasNextPage, isFetchingNextPage, fetchNextPage]);
  const toggle = (row: BatchOrder, on: boolean) =>
    setSelected((current) => {
      const next = new Map(current);
      if (on) next.set(row.id, row);
      else next.delete(row.id);
      return next;
    });
  // Ready's header box ticks every shown row (search-filtered, loaded pages), or clears them once
  // all are ticked; ticks on rows a search hides stay. Print, Ship and Repack then act on them all.
  const shownSelected = rows.filter((row) => selected.has(row.id)).length;
  const allShownSelected = rows.length > 0 && shownSelected === rows.length;
  const toggleAll = () =>
    setSelected((current) => {
      const next = new Map(current);
      for (const row of rows) {
        if (allShownSelected) next.delete(row.id);
        else next.set(row.id, row);
      }
      return next;
    });
  const overLimit = selected.size > MAX_PRINT_ORDERS;

  const beginPicking = useMutation(
    orpc.orders.beginPicking.mutationOptions({
      onSuccess: (order) => {
        toast.success(t("queue.begunPicking", { number: order.number }));
        router.push(zonePath(zoneId, `/pick/${order.id}`));
      },
      onError: (error) => toast.error(errorMessage(error)),
      // A stale version means another station moved it: refetch either way so the row is current,
      // and the suggested batches, since a one-order card begins picking here too.
      onSettled: () =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.pickBatches.key() }),
        ]),
    }),
  );

  // Claiming and opening the pack screen are one tap (SPEC-packing user story 1).
  const startPacking = useMutation(
    orpc.orders.claim.mutationOptions({
      onSuccess: (order) => {
        toast.success(t("queue.startedPacking", { number: order.number }));
        router.push(zonePath(zoneId, `/pack/${order.id}`));
      },
      onError: (error) => toast.error(errorMessage(error)),
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
    }),
  );

  // Claiming and opening the QA screen are one tap, as in packing.
  const startQa = useMutation(
    orpc.orders.claim.mutationOptions({
      onSuccess: (order) => {
        toast.success(t("queue.startedQa", { number: order.number }));
        router.push(zonePath(zoneId, `/qa/${order.id}`));
      },
      onError: (error) => toast.error(errorMessage(error)),
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
    }),
  );

  const claimedByOther = (row: QueueRow) => row.claim !== null && row.claim.userId !== userId;

  return (
    <div className="space-y-4">
      {lateOnly && (
        <div role="status" className="alert alert-warning flex flex-wrap items-center gap-3">
          <span>{t("queue.lateOnly")}</span>
          <Link href={zonePath(zoneId, `/queue/${slug}`)} className="btn btn-sm min-h-11">
            {t("queue.showAll")}
          </Link>
        </div>
      )}
      <SearchField
        value={searchText}
        onChange={setSearchText}
        className="fieldset max-w-md"
        aria-label={t("queue.search")}
      >
        <Label className="sr-only">{t("queue.search")}</Label>
        <Input className="input input-lg w-full" placeholder={t("queue.searchPlaceholder")} />
      </SearchField>

      {showCards && (
        <PendingViewSwitch
          view={view}
          onChange={(next) => {
            setGroupFilter(null);
            setView(next);
          }}
        />
      )}

      {showBeginPicking && view === "suggestions" && (
        <SuggestedBatches
          zoneId={zoneId}
          hidden={search !== ""}
          onBeginPicking={({ id, version }) =>
            beginPicking.mutate({ id, expectedVersion: version })
          }
          beginningId={beginPicking.isPending ? (beginPicking.variables?.id ?? null) : null}
          onSelect={(orders) => setSelected(new Map(orders.map((order) => [order.id, order])))}
        />
      )}

      {showCards && view === "groups" && (
        <PickGroups
          data={groups.data}
          error={groups.error}
          filterKey={filterCard ? groupFilter : null}
          onFilter={setGroupFilter}
          onBeginPicking={({ id, version }) =>
            beginPicking.mutate({ id, expectedVersion: version })
          }
          beginningId={beginPicking.isPending ? (beginPicking.variables?.id ?? null) : null}
          onSelect={(orders) => {
            // Ticks the filter would hide couldn't be reviewed before Pick together.
            setGroupFilter(null);
            setSelected(new Map(orders.map((order) => [order.id, order])));
          }}
          canManageGroups={canManageGroups}
        />
      )}

      {showBeginPicking && (
        <PickTogether selected={[...selected.values()]} onStarted={() => setSelected(new Map())} />
      )}

      {showPrint && (
        <Button
          isDisabled={selected.size === 0 || overLimit}
          isPending={printLabels.isPending}
          onPress={() => printLabels.mutate({ orderIds: [...selected.keys()] })}
        >
          {selected.size > 0
            ? t("queue.printSelected", { count: selected.size })
            : t("queue.printLabels")}
        </Button>
      )}

      {showReady && canShip && (
        <ShipButton orderIds={[...selected.keys()]} onShipped={() => setSelected(new Map())} />
      )}

      {showReady && canRepack && (
        <RepackButton
          orderNumbers={new Map([...selected].map(([id, row]) => [id, row.number]))}
          onRepacked={() => setSelected(new Map())}
        />
      )}

      {showPrint && overLimit && (
        <p role="status" className="text-sm text-warning">
          {t("queue.tooManySelected", { count: selected.size, max: MAX_PRINT_ORDERS })}
        </p>
      )}

      {filterCard && (
        <div role="status" className="flex flex-wrap items-center gap-2">
          <span>
            {t("queue.groups.showing", {
              name:
                filterCard.group?.name ??
                groups.data?.catchAllName ??
                t("pickGroups.catchAllDefault"),
            })}
          </span>
          <Button className="btn-sm btn-ghost" onPress={() => setGroupFilter(null)}>
            {t("queue.showAll")}
          </Button>
        </div>
      )}

      <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
        <table className="table text-base">
          <thead>
            <tr>
              {showPrint && (
                <th className="w-12">
                  <Checkbox
                    aria-label={t("queue.selectAll")}
                    isDisabled={rows.length === 0}
                    isSelected={allShownSelected}
                    isIndeterminate={shownSelected > 0 && !allShownSelected}
                    onChange={toggleAll}
                  >
                    {null}
                  </Checkbox>
                </th>
              )}
              {showBeginPicking && (
                <th>
                  <span className="sr-only">{t("queue.select")}</span>
                </th>
              )}
              <th>{t("queue.number")}</th>
              <th>{t("queue.customer")}</th>
              <th className="text-end">{t("queue.items")}</th>
              <th>{t("queue.priority")}</th>
              {/* Hidden on tablets in portrait: the floor needs the age, not the date. */}
              <th className="hidden lg:table-cell">{t("queue.orderedAt")}</th>
              <th>{t("queue.age")}</th>
              {showReady && <th>{t("queue.packagesColumn")}</th>}
              {showReady && <th>{t("queue.printColumn")}</th>}
              {onHold ? (
                <>
                  <th>{t("queue.heldFrom")}</th>
                  <th>{t("queue.holdReason")}</th>
                </>
              ) : (
                <th>{t("queue.claimedBy")}</th>
              )}
              {showBeginPicking && (
                <th>
                  <span className="sr-only">{t("queue.beginPicking")}</span>
                </th>
              )}
              {showStartPacking && (
                <th>
                  <span className="sr-only">{t("queue.startPacking")}</span>
                </th>
              )}
              {showStartQa && (
                <th>
                  <span className="sr-only">{t("queue.startQa")}</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {queue.isPending && (
              <tr>
                <td colSpan={columns}>{t("common.loading")}</td>
              </tr>
            )}
            {queue.error && (
              <tr>
                <td colSpan={columns} className="text-error">
                  {errorMessage(queue.error)}
                </td>
              </tr>
            )}
            {queue.isSuccess && rows.length === 0 && (
              <tr>
                <td colSpan={columns}>
                  {/* A group's orders past the loaded pages are still on their way. */}
                  {filterIds && unloaded && hasNextPage ? t("common.loading") : t("queue.noOrders")}
                </td>
              </tr>
            )}
            {rows.map((row) => {
              const age = ageParts(row.stageEnteredAt, now);
              const href = `/orders/${row.id}` as const;
              return (
                <tr
                  key={row.id}
                  className="h-16 cursor-pointer hover:bg-base-200"
                  // The whole row is a tap target on tablets; the number link is the accessible one.
                  onClick={(event) => {
                    if (!(event.target as HTMLElement).closest("a, button, label"))
                      router.push(href);
                  }}
                >
                  {showPrint && (
                    <td className="w-12">
                      <Checkbox
                        aria-label={t("queue.selectOrder", { number: row.number })}
                        isSelected={selected.has(row.id)}
                        onChange={(on) => toggle(row, on)}
                      >
                        {null}
                      </Checkbox>
                    </td>
                  )}
                  {showBeginPicking && (
                    <td className="w-12">
                      {!claimedByOther(row) && (
                        <Checkbox
                          aria-label={t("queue.selectOrder", { number: row.number })}
                          isSelected={selected.has(row.id)}
                          onChange={(on) => toggle(row, on)}
                        >
                          {null}
                        </Checkbox>
                      )}
                    </td>
                  )}
                  <td className="font-semibold whitespace-nowrap">
                    <Link href={href} className="link link-hover">
                      #{row.number}
                    </Link>
                    {row.combined && (
                      <span className="ms-2">
                        <CombinedBadge combined={row.combined} number={row.number} />
                      </span>
                    )}
                    {row.externalChange && (
                      <span
                        role="img"
                        aria-label={t("queue.externalChange")}
                        title={t("queue.externalChange")}
                        className="ms-2 text-warning"
                      >
                        ⚠
                      </span>
                    )}
                    <NoteCount count={row.noteCount} className="ms-2" />
                    {row.openIssueCount > 0 && row.topOpenSeverity && (
                      <span
                        role="img"
                        data-testid="queue-issue-badge"
                        data-severity={row.topOpenSeverity}
                        aria-label={t("queue.openIssues", {
                          count: row.openIssueCount,
                          severity: t(`issues.severities.${row.topOpenSeverity}`),
                        })}
                        title={t("queue.openIssues", {
                          count: row.openIssueCount,
                          severity: t(`issues.severities.${row.topOpenSeverity}`),
                        })}
                        className={`badge badge-sm ms-2 ${severityBadge[row.topOpenSeverity]}`}
                      >
                        <span aria-hidden="true">
                          {severityIcon[row.topOpenSeverity]} {row.openIssueCount}
                        </span>
                      </span>
                    )}
                    {row.labelState !== "none" && (
                      <span
                        data-testid="queue-label-badge"
                        data-state={row.labelState}
                        className={`badge badge-sm ms-2 ${labelBadge[row.labelState]}`}
                      >
                        {t(`queue.labelState.${row.labelState}`)}
                      </span>
                    )}
                    {row.unresolvedVoidCount > 0 && (
                      <span
                        role="img"
                        data-testid="queue-void-icon"
                        aria-label={t("queue.unresolvedVoids", { count: row.unresolvedVoidCount })}
                        title={t("queue.unresolvedVoids", { count: row.unresolvedVoidCount })}
                        className="badge badge-sm badge-outline ms-2"
                      >
                        <span aria-hidden="true">⊘</span>
                      </span>
                    )}
                    {stage === "QA" && row.packCheckTrips > 0 && (
                      <span
                        data-testid="queue-pack-checks"
                        className="badge badge-sm badge-warning ms-2 gap-1"
                      >
                        <span aria-hidden="true">⚠</span>
                        {t("queue.packChecks", { count: row.packCheckTrips })}
                      </span>
                    )}
                  </td>
                  <td>
                    {row.piiRedacted ? (
                      <span className="italic opacity-70">{t("order.customerRemoved")}</span>
                    ) : (
                      row.customerName
                    )}
                  </td>
                  <td className="text-end tabular-nums">{row.itemCount}</td>
                  <td>
                    {row.priority > 0 && (
                      <span className={`badge ${priorityBadge[row.priority] ?? "badge-error"}`}>
                        {t(`queue.priorityLevel.${Math.min(row.priority, 2) as 1 | 2}`)}
                      </span>
                    )}
                  </td>
                  <td className="hidden whitespace-nowrap lg:table-cell">
                    {format.dateTime(row.orderedAt, { dateStyle: "short", timeStyle: "short" })}
                  </td>
                  <td
                    className={`whitespace-nowrap ${row.slaBreached ? "font-semibold text-error" : ""}`}
                    title={row.slaBreached ? t("queue.slaBreached") : undefined}
                  >
                    {t(`queue.age${age.unit}`, { count: age.count })}
                    {/* Red alone and a hover title reach neither screen readers nor touch. */}
                    {row.slaBreached && <span className="sr-only"> {t("queue.slaBreached")}</span>}
                  </td>
                  {showReady && (
                    <td>
                      {t("queue.packages", { count: row.packageCount })}
                      {row.shippingSummary && (
                        <span className="block text-sm opacity-70">{row.shippingSummary}</span>
                      )}
                    </td>
                  )}
                  {showReady && (
                    <td data-testid="queue-print-state" data-state={row.printState.kind}>
                      {/* Text, not colour alone, says whether it was printed. */}
                      {row.printState.kind === "printed"
                        ? t("queue.printState.printed", { times: row.printState.times })
                        : t(`queue.printState.${row.printState.kind}`)}
                    </td>
                  )}
                  {onHold ? (
                    <>
                      <td>{row.heldFromStatus && t(`status.${row.heldFromStatus}`)}</td>
                      <td>{row.holdReason && reasonText(row.holdReason)}</td>
                    </>
                  ) : (
                    <td>{row.claim?.userName}</td>
                  )}
                  {showBeginPicking && (
                    <td className="text-end">
                      {!claimedByOther(row) && (
                        <Button
                          isPending={
                            beginPicking.isPending && beginPicking.variables?.id === row.id
                          }
                          onPress={() =>
                            beginPicking.mutate({ id: row.id, expectedVersion: row.version })
                          }
                        >
                          {t("queue.beginPicking")}
                        </Button>
                      )}
                    </td>
                  )}
                  {showStartPacking && (
                    <td className="text-end">
                      {!claimedByOther(row) && (
                        <Button
                          isPending={
                            startPacking.isPending && startPacking.variables?.id === row.id
                          }
                          onPress={() =>
                            startPacking.mutate({ id: row.id, expectedVersion: row.version })
                          }
                        >
                          {t("queue.startPacking")}
                        </Button>
                      )}
                    </td>
                  )}
                  {showStartQa && (
                    <td className="text-end">
                      {!claimedByOther(row) && (
                        <Button
                          isPending={startQa.isPending && startQa.variables?.id === row.id}
                          onPress={() =>
                            startQa.mutate({ id: row.id, expectedVersion: row.version })
                          }
                        >
                          {t("queue.startQa")}
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Filtered to a group, more pages load on their own and add nothing to see. */}
      {queue.hasNextPage && !filterIds && (
        <Button
          className="btn-outline"
          isPending={queue.isFetchingNextPage}
          onPress={() => queue.fetchNextPage()}
        >
          {t("queue.loadMore")}
        </Button>
      )}
    </div>
  );
}
