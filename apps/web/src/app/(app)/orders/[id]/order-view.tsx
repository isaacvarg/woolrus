"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ItemVoidView, OrderView as Order } from "@woolrus/contracts";
import { useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { type Key, Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { MemberShipping } from "@/components/combined/member-shipping";
import { IssueCard } from "@/components/exceptions/issue-card";
import {
  ReportIssueDialog,
  type ReportIssueDialogInput,
} from "@/components/exceptions/report-issue-dialog";
import { VoidDialog } from "@/components/exceptions/void-dialog";
import { VoidRow } from "@/components/exceptions/void-row";
import { InsertHeading } from "@/components/inserts/insert-heading";
import { NoteComposer, type TargetOption } from "@/components/notes/note-composer";
import { useTargetName } from "@/components/notes/note-list";
import { NoteOnTarget, NotesPanel } from "@/components/notes/notes-panel";
import { ReturnsPanel } from "@/components/returns/returns-panel";
import { StartReturnFromIssue } from "@/components/returns/start-return-from-issue";
import { OrderLabels } from "@/components/shipping/order-labels";
import { OrderShippingPanel } from "@/components/shipping/order-shipping";
import { PackageSummary } from "@/components/shipping/package-summary";
import { ShippedLabels } from "@/components/shipping/shipped-labels";
import { StuckLabels } from "@/components/shipping/stuck-labels";
import { WooPushStatus } from "@/components/shipping/woo-push-status";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { formatAddress } from "@/lib/address";
import { useErrorMessage } from "@/lib/errors";
import { isSoldAs, sectionLines } from "@/lib/kit-lines";
import { client, orpc } from "@/lib/orpc";
import { ActivityPanel } from "./activity-panel";
import { CombinedBanner } from "./combined-banner";
import { ExternalChangeBanner } from "./external-change-banner";
import { FreightNote } from "./freight-note";
import { InsertLineMenu } from "./insert-actions";
import { KitLineMenu } from "./kit-correction";
import { LineQuantity } from "./line-quantity";
import { LineWorkers } from "./line-workers";
import { OrderBar } from "./order-actions";
import {
  groupByLabel,
  liveLabels,
  OrderPackageCard,
  OrderShipmentCard,
  PackagesSummary,
} from "./order-package-card";
import { openIssueSummary, orderTabSearch, parseOrderTab } from "./order-tab";

export type FreightNoteAccess = "none" | "read" | "send";

type NoteTargets = {
  all: TargetOption[];
  line: (id: string) => TargetOption;
  pkg: (id: string) => TargetOption;
};

/** What a note on this order can be on, worded as the notes list words it. */
function useNoteTargets(order: Order): NoteTargets {
  const targetName = useTargetName();
  // A sold-as line is never noted itself: notes go on its components (SPEC-kits "Model").
  const lines = order.lines
    .filter((line) => !isSoldAs(line))
    .map((line) => ({
      target: { kind: "item" as const, id: line.id },
      label: targetName({ kind: "item", label: `${line.name} ×${line.quantity}` }),
    }));
  const packages = order.packages.map((pkg) => ({
    target: { kind: "package" as const, id: pkg.id },
    label: targetName({ kind: "package", label: String(pkg.number) }),
  }));
  const all = [
    {
      target: { kind: "order" as const },
      label: targetName({ kind: "order", label: order.number }),
    },
    ...lines,
    ...packages,
  ];
  const find = (options: TargetOption[], id: string) =>
    options.find((o) => o.target.kind !== "order" && o.target.id === id) as TargetOption;
  return { all, line: (id) => find(lines, id), pkg: (id) => find(packages, id) };
}

export function OrderView({
  id,
  userId,
  canWriteCustomer,
  canVoid,
  canReport,
  canRefreshRates,
  canPrint = false,
  canRetryPush = false,
  canVoidShipped = false,
  canPrintInvoice = false,
  canManageKits = false,
  canManageReturns = false,
  freightNote = "none",
  showHistory = true,
}: {
  id: string;
  userId: string | null;
  canWriteCustomer: boolean;
  canVoid: boolean;
  canReport: boolean;
  canRefreshRates: boolean;
  canPrint?: boolean;
  canRetryPush?: boolean;
  /** Admins void or write off a Completed order's labels (SPEC-shipping A1 `label.voidShipped`). */
  canVoidShipped?: boolean;
  canPrintInvoice?: boolean;
  /** Admins see why a pack line is out of date with its kit (SPEC-kits "Which lines can change"). */
  canManageKits?: boolean;
  /** Admins start returns on a Completed order (SPEC-returns `return.manage`). */
  canManageReturns?: boolean;
  /** A freight order's customer note: hidden, read-only (Scheduler) or editable and sendable (Admin). */
  freightNote?: FreightNoteAccess;
  /** False when the viewer's roles may see no part of the activity view: no History tab. */
  showHistory?: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const order = useQuery(orpc.orders.get.queryOptions({ input: { id } }));

  if (order.isPending) return <p>{t("common.loading")}</p>;
  if (order.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(order.error)}
      </p>
    );
  }
  return (
    <OrderLayout
      order={order.data}
      userId={userId}
      canWriteCustomer={canWriteCustomer}
      canVoid={canVoid}
      canReport={canReport}
      canRefreshRates={canRefreshRates}
      canPrint={canPrint}
      canRetryPush={canRetryPush}
      canVoidShipped={canVoidShipped}
      canPrintInvoice={canPrintInvoice}
      canManageKits={canManageKits}
      canManageReturns={canManageReturns}
      freightNote={freightNote}
      showHistory={showHistory}
    />
  );
}

function OrderLayout({
  order,
  userId,
  canWriteCustomer,
  canVoid,
  canReport,
  canRefreshRates,
  canPrint,
  canRetryPush,
  canVoidShipped,
  canPrintInvoice,
  canManageKits,
  canManageReturns,
  freightNote,
  showHistory,
}: {
  order: Order;
  userId: string | null;
  canWriteCustomer: boolean;
  canVoid: boolean;
  canReport: boolean;
  canRefreshRates: boolean;
  canPrint: boolean;
  canRetryPush: boolean;
  canVoidShipped: boolean;
  canPrintInvoice: boolean;
  canManageKits: boolean;
  canManageReturns: boolean;
  freightNote: FreightNoteAccess;
  showHistory: boolean;
}) {
  const t = useTranslations();
  const targets = useNoteTargets(order);
  const notes = { orderId: order.id, canWriteCustomer, targets };
  const tab = parseOrderTab(useSearchParams().get("tab"), { history: showHistory });
  // Next keeps useSearchParams in step with the History API, so Back and Forward switch tabs.
  const selectTab = (key: Key) => {
    const next = parseOrderTab(String(key), { history: showHistory });
    if (next === tab) return;
    const url = `${window.location.pathname}${orderTabSearch(window.location.search, next)}`;
    window.history.pushState(null, "", url);
  };
  // A failed push needs someone; a pending or done one is shipping detail.
  const pushFailed = order.wooPush.status === "FAILED";
  return (
    <section className="mx-auto max-w-6xl space-y-6">
      {/* Pinned while the page scrolls; the details card below scrolls away under it. */}
      <OrderBar order={order} userId={userId} canPrintInvoice={canPrintInvoice} />
      <OrderDetails order={order} />
      <CombinedBanner order={order} />
      <ExternalChangeBanner order={order} />
      {freightNote !== "none" && (
        <FreightNote orderId={order.id} canSend={freightNote === "send"} />
      )}
      {pushFailed && (
        <WooPushStatus orderId={order.id} push={order.wooPush} canRetry={canRetryPush} />
      )}
      {order.status === "READY" && <StuckLabels orderId={order.id} />}
      <Tabs selectedKey={tab} onSelectionChange={selectTab} className="space-y-4">
        <OrderTabList order={order} showHistory={showHistory} />
        <TabPanel id="overview" className="space-y-6 outline-none">
          <OrderLines order={order} notes={notes} canVoid={canVoid} canManageKits={canManageKits} />
          <OrderPackages order={order} notes={notes} />
          {order.status === "COMPLETED" && (
            <ReturnsPanel orderId={order.id} canManage={canManageReturns} />
          )}
        </TabPanel>
        <TabPanel id="shipping" className="space-y-6 outline-none">
          {!pushFailed && (
            <WooPushStatus orderId={order.id} push={order.wooPush} canRetry={canRetryPush} />
          )}
          {order.combined && order.combined.leadOrderId !== order.id ? (
            // A member ships in the lead's boxes: shown read-only, worked on from the lead.
            <MemberShipping combined={order.combined} />
          ) : (
            <>
              {canPrint && (order.status === "READY" || order.status === "COMPLETED") && (
                <OrderLabels orderId={order.id} />
              )}
              {canVoidShipped && order.status === "COMPLETED" && (
                <ShippedLabels orderId={order.id} />
              )}
              {order.packages.length > 0 ? (
                <OrderShippingPanel orderId={order.id} canRefresh={canRefreshRates} />
              ) : (
                <p className="opacity-70">{t("order.tabs.noPackages")}</p>
              )}
            </>
          )}
        </TabPanel>
        <TabPanel id="issues" className="outline-none">
          <ExceptionsPanel
            order={order}
            canReport={canReport}
            canWriteCustomer={canWriteCustomer}
            canManageReturns={canManageReturns}
          />
        </TabPanel>
        <TabPanel id="notes" className="outline-none">
          <NotesPanel
            orderId={order.id}
            canWriteCustomer={canWriteCustomer}
            targets={targets.all}
          />
        </TabPanel>
        {showHistory && (
          <TabPanel id="history" className="outline-none">
            <ActivityPanel id={order.id} />
          </TabPanel>
        )}
      </Tabs>
    </section>
  );
}

const tabClass = ({ isSelected }: { isSelected: boolean }) =>
  `tab min-h-12 shrink-0 gap-2 whitespace-nowrap px-5 text-base outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-primary ${isSelected ? "tab-active font-semibold" : ""}`;

/**
 * The tabs, each with a count where one says something at a glance. On a narrow screen the list
 * scrolls sideways instead of wrapping.
 */
function OrderTabList({ order, showHistory }: { order: Order; showHistory: boolean }) {
  const t = useTranslations();
  // The same queries the Notes panel uses, so opening the tab shows them without a second fetch.
  const notes = useQuery(orpc.notes.list.queryOptions({ input: { orderId: order.id } }));
  const issues = openIssueSummary(order.issues);
  const labels = liveLabels(order.packages).length;
  return (
    <TabList
      aria-label={t("order.tabs.label")}
      className="tabs tabs-border flex-nowrap overflow-x-auto overflow-y-hidden"
    >
      <Tab id="overview" className={tabClass}>
        {t("order.tabs.overview")}
      </Tab>
      <Tab id="shipping" className={tabClass}>
        {t("order.tabs.shipping")}
        <TabCount
          count={labels}
          label={t("order.tabs.labelCount", { count: labels })}
          className="badge-info"
        />
      </Tab>
      <Tab id="issues" className={tabClass}>
        {t("order.tabs.issues")}
        <TabCount
          count={issues.open}
          label={t(issues.critical ? "order.tabs.openIssuesCritical" : "order.tabs.openIssues", {
            count: issues.open,
          })}
          className={issues.critical ? "badge-error" : "badge-warning"}
        />
      </Tab>
      <Tab id="notes" className={tabClass}>
        {t("notes.title")}
        <TabCount
          count={notes.data?.length ?? 0}
          label={t("notes.count", { count: notes.data?.length ?? 0 })}
          className="badge-info"
        />
      </Tab>
      {showHistory && (
        <Tab id="history" className={tabClass}>
          {t("order.tabs.history")}
        </Tab>
      )}
    </TabList>
  );
}

/** A tab's count: the number on screen, a sentence for screen readers, nothing when zero. */
function TabCount({
  count,
  label,
  className,
}: {
  count: number;
  label: string;
  className: string;
}) {
  if (count === 0) return null;
  return (
    <>
      <span
        aria-hidden="true"
        className={`badge badge-sm tabular-nums ${className}`}
        data-testid="tab-count"
      >
        {count}
      </span>
      <span className="sr-only">({label})</span>
    </>
  );
}

/** Who ordered, when, how it ships and where: scrolls away under the sticky bar. */
function OrderDetails({ order }: { order: Order }) {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <dl className="grid grid-cols-2 gap-4 rounded-box bg-base-100 p-4 shadow-sm md:grid-cols-3">
      <div>
        <dt className="text-sm opacity-70">{t("order.customer")}</dt>
        <dd className="font-semibold" data-testid="order-customer">
          {order.piiRedacted ? t("order.customerRemoved") : order.customerName}
        </dd>
        {order.customerEmail && <dd className="text-sm break-all">{order.customerEmail}</dd>}
      </div>
      <div>
        <dt className="text-sm opacity-70">{t("order.orderedAt")}</dt>
        <dd>{format.dateTime(order.orderedAt, { dateStyle: "medium", timeStyle: "short" })}</dd>
      </div>
      <div>
        <dt className="text-sm opacity-70">{t("order.shippingMethod")}</dt>
        <dd>{order.shippingMethod ?? "—"}</dd>
      </div>
      {!order.piiRedacted && (
        <div className="col-span-2 md:col-span-3">
          <dt className="text-sm opacity-70">{t("order.shipTo")}</dt>
          <dd>{formatAddress(order.shippingAddress)}</dd>
        </div>
      )}
      {order.customerNote && (
        <div className="col-span-2 md:col-span-3">
          <dt className="text-sm opacity-70">{t("order.customerNote")}</dt>
          <dd className="whitespace-pre-line">{order.customerNote}</dd>
        </div>
      )}
    </dl>
  );
}

type NotesProps = { orderId: string; canWriteCustomer: boolean; targets: NoteTargets };

/** Whether a void or an undo can still change this order; the server checks it again. */
function isVoidable(order: Order): boolean {
  return (
    order.status !== "COMPLETED" &&
    order.status !== "CANCELLED" &&
    !order.packages.some((p) => p.liveLabel)
  );
}

/**
 * An Admin may change a pack line's resolution, or reset a corrected one, until it's worked
 * (SPEC-kits "UI"); the server lists the lines that aren't worked yet.
 */
function isKitCorrectable(order: Order, line: Order["lines"][number]): boolean {
  return (
    order.kitCorrectableLineIds.includes(line.id) &&
    (isSoldAs(line) || line.resolution === "MANUAL")
  );
}

function OrderLines({
  order,
  notes,
  canVoid,
  canManageKits,
}: {
  order: Order;
  notes: NotesProps;
  canVoid: boolean;
  canManageKits: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const voiding = order.lines.find((l) => l.id === voidingId);
  const mayVoid = canVoid && isVoidable(order);
  // Only a Completed order has returns; the Returns panel reads the same query.
  const returns = useQuery({
    ...orpc.returns.forOrder.queryOptions({ input: { orderId: order.id } }),
    enabled: order.status === "COMPLETED",
  });
  const returned = new Map(
    (returns.data?.lines ?? []).map((line) => [line.orderItemId, line.returnedQuantity]),
  );

  // The pick and pack screens show the same lines, so they refetch too.
  const refresh = () =>
    Promise.all(
      [orpc.orders.key(), orpc.picking.key(), orpc.packing.key()].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  const voidMutation = useMutation({
    mutationFn: (input: { orderItemId: string; quantity: number; reason: string }) =>
      client.voids.void({ orderId: order.id, ...input }),
    onSuccess: (result, input) => {
      const name = order.lines.find((l) => l.id === input.orderItemId)?.name ?? "";
      toast.success(t("voids.done", { count: input.quantity, name }));
      return result;
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: refresh,
  });
  const undoMutation = useMutation({
    mutationFn: (voided: ItemVoidView) => client.voids.undo({ voidId: voided.id }),
    onSuccess: () => toast.success(t("voids.undone")),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: refresh,
  });

  return (
    <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
      {voiding && (
        <VoidDialog
          key={voiding.id}
          line={voiding}
          isOpen
          onOpenChange={(open) => !open && setVoidingId(null)}
          isPending={voidMutation.isPending}
          onConfirm={(input) => voidMutation.mutateAsync({ orderItemId: voiding.id, ...input })}
        />
      )}
      <table className="table text-base" aria-label={t("order.lines")}>
        <thead>
          <tr>
            <th>{t("order.line")}</th>
            <th className="hidden md:table-cell">{t("order.sku")}</th>
            <th className="text-end">{t("order.qty")}</th>
            <th>{t("order.workedBy")}</th>
            <th>{t("order.lineActions")}</th>
          </tr>
        </thead>
        <tbody>
          {sectionLines(order.lines).flatMap((section) => [
            section.insert && (
              <InsertHeading key={`insert-${section.key}`} insert={section.insert} colSpan={5} />
            ),
            ...section.rows.map(({ line, component }) => (
              <tr
                key={line.id}
                className={line.floor || isSoldAs(line) ? "h-16" : "h-16 opacity-60"}
                data-testid={component ? "component-line" : "order-line"}
              >
                <td className={component ? "ps-10" : undefined}>
                  <div className="font-semibold">{line.name}</div>
                  {line.attributes.length > 0 && (
                    // Size, pack and checkout options, as the store names them (store data, not UI text).
                    <dl className="mt-1 space-y-0.5 text-sm">
                      {line.attributes.map((a, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: names can repeat; order is fixed
                        <div key={i}>
                          <dt className="inline text-base-content/70">{a.name}:</dt>{" "}
                          <dd className="inline font-medium">{a.option}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {order.removableInsertLineIds.includes(line.id) && (
                    <div className="float-end">
                      <InsertLineMenu orderId={order.id} orderVersion={order.version} line={line} />
                    </div>
                  )}
                  {isKitCorrectable(order, line) && (
                    <div className="float-end">
                      <KitLineMenu
                        orderId={order.id}
                        orderVersion={order.version}
                        line={line}
                        onChanged={refresh}
                      />
                    </div>
                  )}
                  {line.resolution === "MANUAL" && (
                    <span className="badge badge-outline badge-sm me-1" data-testid="kit-manual">
                      {t(
                        line.kit
                          ? "order.kitCorrection.manualKit"
                          : "order.kitCorrection.shipAsSold",
                      )}
                    </span>
                  )}
                  {/* An inserted kit's heading already says where it came from. */}
                  {isSoldAs(line)
                    ? line.insert === null && (
                        <span className="badge badge-info badge-sm">{t("order.boughtAsPack")}</span>
                      )
                    : !line.floor && (
                        <span className="badge badge-ghost badge-sm">{t("order.notPhysical")}</span>
                      )}
                  {canManageKits && line.kitOutOfDate && (
                    <div className="mt-1" data-testid="kit-out-of-date">
                      <span className="badge badge-warning badge-sm">
                        {t("order.kitOutOfDate.badge")}
                      </span>
                      <p className="text-sm text-base-content/70">
                        {t(`order.kitOutOfDate.${line.kitOutOfDate}`, {
                          kit: line.kit?.name ?? "",
                        })}
                      </p>
                    </div>
                  )}
                  {line.substitutionNote && <div className="text-sm">{line.substitutionNote}</div>}
                  {/* An undone void is history, not state: the line is whole again. */}
                  {order.voids
                    .filter((v) => v.orderItemId === line.id && v.undoneAt === null)
                    .map((voided) => (
                      <VoidRow
                        key={voided.id}
                        voided={voided}
                        lineQuantity={line.quantity}
                        onUndo={mayVoid ? (v) => undoMutation.mutate(v) : undefined}
                        isPending={
                          undoMutation.isPending && undoMutation.variables?.id === voided.id
                        }
                      />
                    ))}
                </td>
                <td className="hidden md:table-cell">{line.sku}</td>
                <td className="text-end">
                  <LineQuantity
                    ordered={line.quantity}
                    active={line.activeQuantity}
                    returned={returned.get(line.id) ?? 0}
                  />
                </td>
                <td>
                  <LineWorkers line={line} />
                </td>
                <td>
                  <div className="flex items-center gap-1">
                    {/* A pack bought as a kit takes no note or void: its items do. */}
                    {!isSoldAs(line) && (
                      <NoteOn
                        notes={notes}
                        option={notes.targets.line(line.id)}
                        count={line.noteCount}
                      />
                    )}
                    {mayVoid && !isSoldAs(line) && line.activeQuantity > 0 && (
                      <Button
                        className="btn-outline btn-error btn-sm"
                        onPress={() => setVoidingId(line.id)}
                        aria-label={t("voids.title", { name: line.name })}
                      >
                        {t("voids.button")}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            )),
          ])}
        </tbody>
      </table>
    </div>
  );
}

function NoteOn({
  notes,
  option,
  count,
}: {
  notes: NotesProps;
  option: TargetOption;
  count: number;
}) {
  return (
    <NoteOnTarget
      orderId={notes.orderId}
      canWriteCustomer={notes.canWriteCustomer}
      targets={notes.targets.all}
      target={option.target}
      name={option.label}
      count={count}
    />
  );
}

function OrderPackages({ order, notes }: { order: Order; notes: NotesProps }) {
  const t = useTranslations();
  // The package whose Add note was chosen from its menu: the composer opens preset to it.
  const [noteOn, setNoteOn] = useState<TargetOption | null>(null);
  if (order.packages.length === 0) return null;
  const shipments = groupByLabel(order.packages);
  const anyTogether = shipments.some((s) => s.packages.length > 1);
  const card = (pkg: Order["packages"][number], grouped: boolean) => (
    <OrderPackageCard
      key={pkg.id}
      pkg={pkg}
      summary={<PackageSummary pkg={pkg} className="mt-1 text-sm" />}
      grouped={grouped}
      onAddNote={() => setNoteOn(notes.targets.pkg(pkg.id))}
    />
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="text-xl font-bold">{t("order.packages")}</h2>
        <PackagesSummary packages={order.packages} />
      </div>
      {/* One shipment per row when some ship together, so a pair never sits beside a single. */}
      <ul className={`grid gap-2 ${anyTogether ? "" : "md:grid-cols-2"}`}>
        {shipments.map(({ key, packages }) =>
          packages.length > 1 ? (
            <OrderShipmentCard key={key} packages={packages}>
              {packages.map((pkg) => card(pkg, true))}
            </OrderShipmentCard>
          ) : (
            packages.map((pkg) => card(pkg, false))
          ),
        )}
      </ul>
      {noteOn && (
        <Dialog
          isOpen
          onOpenChange={(open) => !open && setNoteOn(null)}
          title={t("notes.addOn", { target: noteOn.label })}
        >
          {(close) => (
            <NoteComposer
              orderId={notes.orderId}
              canWriteCustomer={notes.canWriteCustomer}
              targets={notes.targets.all}
              initialTarget={noteOn.target}
              onAdded={close}
            />
          )}
        </Dialog>
      )}
    </div>
  );
}

/** The order's quality issues, open first, with the button that reports a new one (FR-QI-01). */
function ExceptionsPanel({
  order,
  canReport,
  canWriteCustomer,
  canManageReturns,
}: {
  order: Order;
  canReport: boolean;
  canWriteCustomer: boolean;
  canManageReturns: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [reporting, setReporting] = useState(false);
  const report = useMutation({
    mutationFn: (input: ReportIssueDialogInput) =>
      client.issues.report({ orderId: order.id, ...input }),
    onSuccess: () => toast.success(t("issues.reported")),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
  });
  const targets = [
    ...order.lines
      .filter((l) => !isSoldAs(l))
      .map((l) => ({
        orderItemId: l.id,
        label: t("issues.line", { name: l.name }),
      })),
    ...order.packages.map((p) => ({
      packageId: p.id,
      label: t("issues.package", { number: p.number }),
    })),
  ];

  return (
    <section aria-labelledby="exceptions-heading" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="exceptions-heading" className="text-xl font-bold">
          {t("issues.panel")}
        </h2>
        {canReport && order.status !== "CANCELLED" && (
          <Button className="btn-outline btn-warning" onPress={() => setReporting(true)}>
            {t("issues.button")}
          </Button>
        )}
      </div>
      {reporting && (
        <ReportIssueDialog
          orderId={order.id}
          status={order.status}
          heldFromStatus={order.heldFromStatus}
          canWriteCustomer={canWriteCustomer}
          targets={targets}
          isOpen
          onOpenChange={(open) => !open && setReporting(false)}
          isPending={report.isPending}
          onReport={report.mutateAsync}
        />
      )}
      {order.issues.length === 0 ? (
        <p className="text-sm opacity-70">{t("issues.none")}</p>
      ) : (
        <ul className="space-y-2">
          {order.issues.map((issue) => (
            <li key={issue.id} className="space-y-2">
              <IssueCard issue={issue} />
              {canManageReturns && order.status === "COMPLETED" && issue.customerReported && (
                <StartReturnFromIssue orderId={order.id} issue={issue} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
