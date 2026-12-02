"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QaPackage, QaResult, QaRow, QaView } from "@woolrus/contracts";
import { formatWeight } from "@woolrus/core/format";
import {
  ArrowUpRight,
  Box,
  Check,
  Flag,
  MessageSquareWarning,
  Package,
  Weight,
} from "lucide-react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { OrderChip } from "@/components/combined/order-chip";
import { ReportIssueFlow } from "@/components/exceptions/report-issue-flow";
import { CustomsNotice } from "@/components/shipping/customs-notice";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { costConfirmOf, useErrorMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { client, orpc } from "@/lib/orpc";
import { playScanSound, useScanner } from "@/lib/scanner";
import { randomUUID } from "@/lib/uuid";
import { useZonePath } from "@/lib/zones";
import { ScanBanner, type ScanOutcome } from "../../pick/[orderId]/pick-screen";
import { hasLiveLabel } from "./live-label";
import { ChecksBadge, PackageChecks, QaUnmet, trippedCard } from "./qa-checks";
import { QaDrawer } from "./qa-drawer";
import { RowLots } from "./qa-lots";
import { RatesTable, RefreshRatesButton, reasonSavesSettled } from "./qa-rates";
import { FailedPackages, isUnknownPurchase, MarkNotBought } from "./qa-settle";
import { isVoidable, VoidLabelButton } from "./qa-void";

// The QA screen (SPEC-qa "UI", FR-QA-01). A tap verifies a row in full and a second tap clears
// it. Taps apply at once and the server confirms them (NFR-PERF-02); writes run one at a time per
// order so they land in the order they were made.

const priorityBadge: Record<number, string> = {
  0: "badge-info",
  1: "badge-warning",
  2: "badge-error",
};

/** What the server will make of a tap, so the screen can show it before the answer comes. */
function applyTap(view: QaView, rowId: string, verified: boolean): QaView {
  const tapped = (row: QaRow) =>
    row.id === rowId ? { ...row, verifiedQuantity: verified ? row.quantity : 0 } : row;
  return {
    ...view,
    packages: view.packages.map((pkg) => ({ ...pkg, rows: pkg.rows.map(tapped) })),
    lines: view.lines.map(tapped),
  };
}

/** The cost guard's "Buy anyway?" (SPEC-qa "Cost guard"). */
function CostConfirmDialog({
  ask,
  onCancel,
  onConfirm,
}: {
  ask: { labelCostCents: number; chargedCents: number } | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <Dialog
      title={t("qa.costConfirm.title")}
      isOpen={ask !== null}
      onOpenChange={(open) => !open && onCancel()}
    >
      {() => (
        <>
          <p data-testid="qa-cost-confirm-body">
            {ask &&
              t("qa.costConfirm.body", {
                cost: money(format, ask.labelCostCents),
                charged: money(format, ask.chargedCents),
              })}
          </p>
          <div className="flex justify-end gap-2">
            <Button className="btn-ghost" onPress={onCancel}>
              {t("qa.costConfirm.cancel")}
            </Button>
            <Button className="btn-primary" onPress={onConfirm} data-testid="qa-cost-confirm">
              {t("qa.costConfirm.confirm")}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

export function QaScreen({
  orderId,
  userId,
  canVerify,
  canPurchase,
  canVoid,
  canSettle,
  canReport,
  canWriteCustomer,
}: {
  orderId: string;
  userId: string | null;
  canVerify: boolean;
  canPurchase: boolean;
  canVoid: boolean;
  canSettle: boolean;
  canReport: boolean;
  canWriteCustomer: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const view = useQuery(orpc.qa.screen.queryOptions({ input: { orderId } }));

  if (view.isPending) return <p>{t("common.loading")}</p>;
  if (view.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(view.error)}
      </p>
    );
  }
  return (
    <QaLayout
      view={view.data}
      userId={userId}
      canVerify={canVerify}
      canPurchase={canPurchase}
      canVoid={canVoid}
      canSettle={canSettle}
      canReport={canReport}
      canWriteCustomer={canWriteCustomer}
    />
  );
}

function QaLayout({
  view,
  userId,
  canVerify,
  canPurchase,
  canVoid,
  canSettle,
  canReport,
  canWriteCustomer,
}: {
  view: QaView;
  userId: string | null;
  canVerify: boolean;
  canPurchase: boolean;
  canVoid: boolean;
  canSettle: boolean;
  canReport: boolean;
  canWriteCustomer: boolean;
}) {
  const t = useTranslations();
  const inZone = useZonePath();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const { order } = view;
  const viewKey = orpc.qa.screen.queryKey({ input: { orderId: order.id } });
  const writeKey = ["qaWrite", order.id];
  const purchasing = view.purchase.kind === "purchasing";
  // Freight zones verify items only: no rates, no labels, nothing to buy (SPEC-zones).
  const freight = view.shippingMode === "FREIGHT";
  // QA before packing verifies the picked lines: there are no packages yet (SPEC-zones).
  const byLine = view.stageOrder === "PICK_QA_PACK";
  const [reporting, setReporting] = useState<{ orderItemId?: string; packageId?: string } | null>(
    null,
  );
  const mayReport = canReport && order.status !== "COMPLETED" && order.status !== "CANCELLED";
  const mayVerify =
    canVerify && order.status === "QA" && order.claim?.userId === userId && !purchasing;

  // The package a scan goes to, and the one whose card shows: the tile or card touched last, else
  // the first with something unverified. A scan that verifies a package's last item moves on.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focused =
    view.packages.find((p) => p.id === focusedId) ??
    view.packages.find((p) => p.rows.some((r) => r.verifiedQuantity < r.quantity)) ??
    view.packages[0];
  const [scanned, setScanned] = useState<ScanOutcome | null>(null);

  const scan = useMutation({
    mutationKey: writeKey,
    // Same lane as taps: a scan and a tap on the same row land in the order they were made.
    scope: { id: `qa:${order.id}` },
    // The id is made with the scan, not per request, so a retried request replays it.
    mutationFn: ({ pkg, code, scanId }: { pkg?: QaPackage; code: string; scanId: string }) =>
      client.qa.scan({ orderId: order.id, packageId: pkg?.id, code, scanId }),
    onSuccess: async (result: QaResult, { pkg }) => {
      playScanSound(true);
      const rowsBefore = pkg ? pkg.rows : view.lines;
      const rowsAfter = pkg ? result.packages.find((p) => p.id === pkg.id)?.rows : result.lines;
      const before = new Map(rowsBefore.map((r) => [r.id, r.verifiedQuantity]));
      const row = rowsAfter?.find((r) => r.verifiedQuantity > (before.get(r.id) ?? 0));
      setScanned({
        ok: true,
        at: Date.now(),
        message: t("qa.scanned", {
          name: row?.name ?? "",
          verified: row?.verifiedQuantity ?? 0,
          quantity: row?.quantity ?? 0,
        }),
      });
      if (queryClient.isMutating({ mutationKey: writeKey }) > 1) return;
      await queryClient.cancelQueries({ queryKey: viewKey });
      queryClient.setQueryData<QaView>(viewKey, (v) => (v ? { ...v, ...result } : v));
    },
    onError: (error) => {
      playScanSound(false);
      setScanned({
        ok: false,
        at: Date.now(),
        message: errorMessage(error),
        amber: alreadyVerifiedKeys.includes(
          (error as { data?: { messageKey?: string } }).data?.messageKey ?? "",
        ),
      });
    },
  });
  useScanner((code) => {
    if (byLine) {
      scan.mutate({ code, scanId: randomUUID() });
      return;
    }
    if (!focused) return;
    scan.mutate({ pkg: focused, code, scanId: randomUUID() });
  }, mayVerify);

  // The cost guard's question; confirming resends with `confirmCost`.
  const [costAsk, setCostAsk] = useState<{ labelCostCents: number; chargedCents: number } | null>(
    null,
  );
  const complete = useMutation({
    mutationFn: async (confirmCost?: boolean) => {
      await reasonSavesSettled(queryClient, order.id);
      return client.orders.completeQa({
        id: order.id,
        expectedVersion: order.version,
        confirmCost,
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: viewKey }),
    onError: (error) => {
      const ask = costConfirmOf(error);
      if (ask) {
        setCostAsk(ask);
        return;
      }
      toast.error(errorMessage(error));
      void queryClient.invalidateQueries({ queryKey: viewKey });
    },
  });
  const mayComplete =
    canPurchase &&
    order.status === "QA" &&
    order.claim?.userId === userId &&
    view.unmet.length === 0 &&
    !purchasing;

  const tap = useMutation({
    mutationKey: writeKey,
    // One at a time per order: a tap and its undo reach the server in the order they were made.
    scope: { id: `qa:${order.id}` },
    mutationFn: ({ row, verified }: { row: QaRow; verified: boolean }) =>
      client.qa.setVerified({
        ...(byLine ? { orderItemId: row.id } : { packageItemId: row.id }),
        verified,
        idempotencyKey: randomUUID(),
      }),
    onMutate: async ({ row, verified }) => {
      await queryClient.cancelQueries({ queryKey: viewKey });
      const previous = queryClient.getQueryData<QaView>(viewKey);
      if (previous) queryClient.setQueryData(viewKey, applyTap(previous, row.id, verified));
      return { previous };
    },
    onSuccess: async (result: QaResult) => {
      // Later taps are already on screen; only the last answer may replace them.
      if (queryClient.isMutating({ mutationKey: writeKey }) > 1) return;
      await queryClient.cancelQueries({ queryKey: viewKey });
      queryClient.setQueryData<QaView>(viewKey, (v) => (v ? { ...v, ...result } : v));
    },
    onError: (error, _tap, context) => {
      if (context?.previous) queryClient.setQueryData(viewKey, context.previous);
      toast.error(errorMessage(error));
      void queryClient.invalidateQueries({ queryKey: viewKey });
    },
  });

  return (
    <section className="mx-auto max-w-6xl space-y-4 pb-28">
      <CostConfirmDialog
        ask={costAsk}
        onCancel={() => setCostAsk(null)}
        onConfirm={() => {
          setCostAsk(null);
          complete.mutate(true);
        }}
      />
      {reporting && (
        <ReportIssueFlow
          key={reporting.orderItemId ?? reporting.packageId}
          order={order}
          canWriteCustomer={canWriteCustomer}
          targets={[
            ...view.lines.map((row) => ({
              orderItemId: row.orderItemId,
              label: t("issues.line", { name: row.name }),
            })),
            ...view.packages.flatMap((pkg) => [
              { packageId: pkg.id, label: t("issues.package", { number: pkg.number }) },
              ...pkg.rows.map((row) => ({
                orderItemId: row.orderItemId,
                label: t("issues.line", { name: row.name }),
              })),
            ]),
          ]}
          initialTarget={reporting}
          onClose={() => setReporting(null)}
        />
      )}
      <QaHeader view={view} />
      <QaBanner view={view} userId={userId} />
      {view.customerNote && (
        <div className="alert alert-info">
          <span className="font-semibold">{t("order.customerNote")}:</span>
          <span className="whitespace-pre-line">{view.customerNote}</span>
        </div>
      )}
      {view.orderIssueIds.length > 0 && (
        <div role="alert" className="alert alert-error" data-testid="qa-order-critical">
          <span aria-hidden="true">⚠</span>
          {t("qa.orderCritical", { count: view.orderIssueIds.length })}
        </div>
      )}
      {!freight && (
        <>
          <PurchaseBanner view={view} />
          <div className="flex justify-end">
            <RefreshRatesButton
              orderId={order.id}
              disabled={!mayVerify || view.packages.every((p) => hasLiveLabel(p))}
            />
          </div>
        </>
      )}
      {mayVerify && <ScanBanner outcome={scanned} linkTo={[]} linking={false} onLink={() => {}} />}

      {canPurchase && order.status === "QA" && order.claim?.userId === userId && !purchasing && (
        <QaUnmet unmet={view.unmet} />
      )}

      {byLine ? (
        <LinesCard
          rows={view.lines}
          orderId={order.id}
          disabled={!mayVerify}
          scanning={mayVerify}
          onReport={mayReport ? (row) => setReporting({ orderItemId: row.orderItemId }) : undefined}
          onTap={(row) => tap.mutate({ row, verified: row.verifiedQuantity < row.quantity })}
        />
      ) : view.packages.length === 0 || !focused ? (
        <p className="alert">{t("qa.nothingToVerify")}</p>
      ) : (
        <>
          <PackageTiles packages={view.packages} selectedId={focused.id} onSelect={setFocusedId} />
          <PackageCard
            key={focused.id}
            pkg={focused}
            total={view.packages.length}
            freight={freight}
            orderId={order.id}
            orderNumber={order.number}
            canSettle={canSettle}
            disabled={!mayVerify}
            canVoid={canVoid && order.status === "QA"}
            scanning={mayVerify}
            onFocus={() => setFocusedId(focused.id)}
            onReport={
              mayReport ? (row) => setReporting({ orderItemId: row.orderItemId }) : undefined
            }
            onTap={(row) => {
              setFocusedId(focused.id);
              tap.mutate({ row, verified: row.verifiedQuantity < row.quantity });
            }}
          />
        </>
      )}

      {(purchasing || mayComplete) && (
        <footer
          data-toast-clearance
          className="fixed inset-x-0 bottom-0 z-10 flex justify-end border-t border-base-300 bg-base-100 p-4"
        >
          {purchasing ? (
            <Link
              href={inZone("/queue/qa")}
              className="btn btn-primary"
              data-testid="qa-next-order"
            >
              {t("qa.nextOrder")}
            </Link>
          ) : (
            <Button
              className="btn-primary"
              onPress={() => complete.mutate(undefined)}
              isDisabled={complete.isPending}
              data-testid="qa-complete"
            >
              {t("qa.complete")}
            </Button>
          )}
        </footer>
      )}
    </section>
  );
}

function QaHeader({ view }: { view: QaView }) {
  const t = useTranslations();
  const { order } = view;
  const level = Math.min(order.priority, 2) as 0 | 1 | 2;
  return (
    <header className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-3xl font-bold">{t("qa.title", { number: order.number })}</h1>
        <span
          className={`badge badge-lg gap-1.5 font-semibold ${priorityBadge[level]}`}
          data-testid="qa-priority"
        >
          <Flag className="size-4" aria-hidden="true" />
          {t("qa.priorityLabel", { level: t(`queue.priorityLevel.${level}`) })}
        </span>
        <span className="ms-auto flex items-center gap-2">
          <QaDrawer view={view} />
          <Link href={`/orders/${order.id}`} className="btn btn-outline btn-sm min-h-12 gap-2">
            <ArrowUpRight className="size-4" aria-hidden="true" />
            {t("qa.openOrder")}
          </Link>
        </span>
      </div>
      <p className="text-lg">{order.customerName}</p>
      <CustomsNotice orderId={order.id} />
    </header>
  );
}

/** Why the screen is locked, when it is: the order left QA, or the claim isn't the viewer's. */
function QaBanner({ view, userId }: { view: QaView; userId: string | null }) {
  const t = useTranslations();
  const { order } = view;
  let message: string | null = null;
  if (order.status !== "QA") {
    message = t("qa.notInQa", { status: t(`status.${order.status}`) });
  } else if (!order.claim) {
    message = t("qa.notClaimed");
  } else if (order.claim.userId !== userId) {
    message = t("pack.claimedByOther", { name: order.claim.userName });
  }
  if (!message) return null;
  return (
    <div role="status" className="alert alert-warning" data-testid="qa-banner">
      <span className="grow">{message}</span>
      <Link href={`/orders/${order.id}`} className="btn-sm">
        {t("pack.orderDetails")}
      </Link>
    </div>
  );
}

function PurchaseBanner({ view }: { view: QaView }) {
  const t = useTranslations();
  const { purchase } = view;
  if (purchase.kind === "purchasing") {
    return (
      <div role="status" className="alert alert-info" data-testid="qa-buying">
        {t("qa.buying", { bought: purchase.bought, total: purchase.total })}
      </div>
    );
  }
  return <FailedPackages view={view} />;
}

/** The refusals for a unit already verified, shown amber rather than red. */
const alreadyVerifiedKeys = ["errors.qa.scanAlreadyVerified", "errors.qa.scanLineAlreadyVerified"];

/**
 * QA before packing (SPEC-zones): the picked lines, tapped or scanned like a package's rows. A
 * scan goes to the first matching line still short, so there is no card to aim at.
 */
function LinesCard({
  rows,
  orderId,
  disabled,
  scanning,
  onTap,
  onReport,
}: {
  rows: QaRow[];
  orderId: string;
  disabled: boolean;
  scanning: boolean;
  onTap: (row: QaRow) => void;
  onReport?: (row: QaRow) => void;
}) {
  const t = useTranslations();
  const verified = rows.filter((r) => r.verifiedQuantity === r.quantity).length;
  return (
    <section
      aria-label={t("qa.lines")}
      className="space-y-3 rounded-box bg-base-100 p-4 shadow-sm"
      data-testid="qa-lines"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-bold">
          {t("qa.lines")}
          {scanning && <span className="badge badge-primary ms-2">{t("qa.scanningHere")}</span>}
        </h2>
        <span className="text-sm" data-testid="qa-lines-count">
          {t("qa.verifiedCount", { verified, total: rows.length })}
        </span>
      </div>
      <p className="text-sm opacity-70">{t("qa.linesHint")}</p>
      <ul className="grid gap-3">
        {rows.map((row) => (
          <RowButton
            key={row.id}
            row={row}
            orderId={orderId}
            disabled={disabled}
            onTap={() => onTap(row)}
            onReport={onReport ? () => onReport(row) : undefined}
          />
        ))}
      </ul>
    </section>
  );
}

const labelKeys = {
  PURCHASING: "qa.labelPurchasing",
  ACTIVE: "qa.labelActive",
  PURCHASE_FAILED: "qa.labelFailed",
  VOID_REQUESTED: "qa.labelVoidRequested",
  VOIDED: "qa.labelVoided",
  VOID_REJECTED: "qa.labelVoidRejected",
  WRITTEN_OFF: "qa.labelWrittenOff",
} as const;

function PackageCard({
  pkg,
  total,
  freight,
  orderId,
  orderNumber,
  canSettle,
  disabled,
  canVoid,
  scanning,
  onFocus,
  onTap,
  onReport,
}: {
  pkg: QaPackage;
  /** Live packages on the order, for "Pallet 2 of 3". */
  total: number;
  /** A freight zone's order: the rate and label sections are hidden. */
  freight: boolean;
  orderId: string;
  orderNumber: string;
  canSettle: boolean;
  disabled: boolean;
  canVoid: boolean;
  /** Scans go to the card on screen; says so while the viewer can scan. */
  scanning: boolean;
  onFocus: () => void;
  onTap: (row: QaRow) => void;
  onReport?: (row: QaRow) => void;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const verified = pkg.rows.filter((r) => r.verifiedQuantity === r.quantity).length;
  const { label } = pkg;
  const title =
    pkg.kind === "PALLET"
      ? t("qa.pallet", { number: pkg.number, total })
      : t("qa.package", { number: pkg.number });
  return (
    <section
      onPointerDown={onFocus}
      aria-label={title}
      className={`space-y-3 rounded-box p-4 shadow-sm ${pkg.trips.length > 0 ? trippedCard : "bg-base-100"}`}
      data-testid="qa-package"
      data-package={pkg.number}
      data-focused={scanning || undefined}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-bold">
          {title}
          {scanning && <span className="badge badge-primary ms-2">{t("qa.scanningHere")}</span>}
          <ChecksBadge pkg={pkg} />
        </h2>
        <span className="text-sm" data-testid="qa-package-count">
          {t("qa.verifiedCount", { verified, total: pkg.rows.length })}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-lg">
        <PackageBox pkg={pkg} />
        <PackageWeight weightOz={pkg.weightOz} />
      </div>
      <PackageChecks pkg={pkg} orderId={orderId} disabled={disabled} />
      <ul className="grid gap-3">
        {pkg.rows.map((row) => (
          <RowButton
            key={row.id}
            row={row}
            orderId={orderId}
            disabled={disabled}
            onTap={() => onTap(row)}
            onReport={onReport ? () => onReport(row) : undefined}
          />
        ))}
      </ul>
      {!freight && <RatesTable orderId={orderId} pkg={pkg} disabled={disabled} />}
      {!freight && label && (
        <div className="rounded-box bg-base-200 p-3 text-sm" data-testid="qa-label">
          <div className="font-semibold">{t(labelKeys[label.status])}</div>
          {label.trackingNumber && <div>{t("qa.tracking", { number: label.trackingNumber })}</div>}
          {label.costCents !== null && label.quotedAmountCents !== null && (
            <div>
              {t("qa.cost", {
                cost: money(format, label.costCents),
                quoted: money(format, label.quotedAmountCents),
              })}
            </div>
          )}
          {label.error && t.has(label.error as never) && <div>{t(label.error as never)}</div>}
          {canVoid && isVoidable(label) && <VoidLabelButton orderId={orderId} label={label} />}
          {canSettle && isUnknownPurchase(pkg) && (
            <MarkNotBought orderId={orderId} orderNumber={orderNumber} pkg={pkg} />
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One tile per package: picks the package whose card shows and where scans go. Green once every
 * row is verified; the selected one carries a ring, so both states read at once.
 */
function PackageTiles({
  packages,
  selectedId,
  onSelect,
}: {
  packages: QaPackage[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const t = useTranslations();
  return (
    <ul className="flex flex-wrap gap-3" aria-label={t("qa.packages")}>
      {packages.map((pkg) => {
        const verified = pkg.rows.filter((r) => r.verifiedQuantity === r.quantity).length;
        const done = pkg.rows.length > 0 && verified === pkg.rows.length;
        const selected = pkg.id === selectedId;
        return (
          <li key={pkg.id}>
            <Button
              onPress={() => onSelect(pkg.id)}
              aria-pressed={selected}
              aria-label={t(pkg.kind === "PALLET" ? "qa.palletTile" : "qa.packageTile", {
                number: pkg.number,
                verified,
                total: pkg.rows.length,
              })}
              data-testid="qa-package-tile"
              data-package={pkg.number}
              data-selected={selected}
              data-verified={done}
              className={`relative h-20 min-w-20 flex-col gap-1 rounded-box border-2 px-3 ${
                done
                  ? "border-success bg-success/15 text-success hover:bg-success/25"
                  : "border-base-300 bg-base-100"
              } ${selected ? "ring-4 ring-primary ring-offset-2 ring-offset-base-200" : ""}`}
            >
              <Package className="size-7" aria-hidden="true" />
              <span className="text-xl font-bold tabular-nums">{pkg.number}</span>
              {done && (
                <Check
                  className="absolute end-1 top-1 size-4 rounded-full bg-success p-0.5 text-success-content"
                  aria-hidden="true"
                />
              )}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The package's box and its dimensions, set like the weight beside it. Inside or outside
 * dimensions by `Settings.boxDimensionsShown`; a custom size or pallet has only its own.
 */
function PackageBox({ pkg }: { pkg: QaPackage }) {
  const t = useTranslations();
  const settings = useQuery(orpc.settings.public.queryOptions());
  const size =
    settings.data?.boxDimensionsShown === "OUTSIDE" ? pkg.outerDimensions : pkg.dimensions;
  const name =
    pkg.kind === "PALLET"
      ? t("qa.palletKind")
      : pkg.boxName
        ? t("qa.box", { name: pkg.boxName })
        : t("qa.customBox");
  return (
    <span
      className="flex flex-wrap items-center gap-x-1.5 font-semibold"
      data-testid="qa-package-box"
    >
      <Box className="size-4" aria-hidden="true" />
      {name}
      {size && (
        <span className="font-normal tabular-nums" data-testid="qa-package-dimensions">
          {" · "}
          {t("pack.dimensions", {
            length: size.lengthIn,
            width: size.widthIn,
            height: size.heightIn,
          })}
        </span>
      )}
    </span>
  );
}

/** The package's weight from packing, in the store's display unit. */
function PackageWeight({ weightOz }: { weightOz: number | null }) {
  const t = useTranslations();
  const locale = useLocale();
  const settings = useQuery(orpc.settings.public.queryOptions());
  // Until settings load, use the schema default so the card isn't held back.
  const weightDisplay = settings.data?.weightDisplay ?? "LB_OZ";
  return (
    <span
      className="flex items-center gap-1.5 font-semibold tabular-nums"
      data-testid="qa-package-weight"
    >
      <Weight className="size-4" aria-hidden="true" />
      <span className="sr-only">{t("pack.weight")}:</span>
      {weightOz === null ? t("qa.noWeight") : formatWeight(weightOz, weightDisplay, locale)}
    </span>
  );
}

/** An option's name as a label: "Color" reads "Color:", a question keeps its own "?". */
function noteLabel(name: string) {
  return /[?:]$/.test(name.trim()) ? name : `${name}:`;
}

/**
 * A row as a card like Picking's and Packing's (issue #280): a tap on it verifies the row in full
 * or clears it, its lots sit inside the card, and Report issue is an icon in its corner.
 */
function RowButton({
  row,
  orderId,
  disabled,
  onTap,
  onReport,
}: {
  row: QaRow;
  orderId: string;
  disabled: boolean;
  onTap: () => void;
  onReport?: () => void;
}) {
  const t = useTranslations();
  const done = row.verifiedQuantity === row.quantity;
  return (
    <li
      className={`relative rounded-box border-2 shadow-sm ${
        done ? "border-success bg-success/10" : "border-base-300 bg-base-100"
      } ${row.criticalIssueId ? "ring-2 ring-error" : ""}`}
    >
      <Button
        isDisabled={disabled}
        onPress={onTap}
        aria-pressed={done}
        aria-label={
          done
            ? t("qa.clearRow", { name: row.name })
            : t("qa.verifyRow", { name: row.name, quantity: row.quantity })
        }
        data-testid="qa-row"
        data-verified={done}
        className={`btn-ghost h-auto min-h-32 w-full flex-nowrap items-start justify-start gap-4 whitespace-normal rounded-box border-0 bg-transparent p-4 text-start font-normal ${
          onReport ? "pe-14" : ""
        }`}
      >
        {row.imageUrl ? (
          // biome-ignore lint/performance/noImgElement: store-hosted thumbnail, sized by the card
          <img src={row.imageUrl} alt="" className="size-24 shrink-0 rounded-box object-cover" />
        ) : (
          <span className="size-24 shrink-0 rounded-box bg-base-200" aria-hidden="true" />
        )}
        <span className="min-w-0 grow space-y-1 wrap-anywhere">
          <span className="block text-xl font-bold">{row.name}</span>
          {row.sku && <span className="block text-sm">{t("qa.sku", { sku: row.sku })}</span>}
          {row.orderNumber && (
            <span className="block">
              <OrderChip number={row.orderNumber} />
            </span>
          )}
          {row.attributes.length > 0 && (
            <span className="block space-y-0.5 text-sm" data-testid="qa-row-notes">
              {row.attributes.map((a) => (
                <span key={`${a.name}:${a.option}`} className="block">
                  <span className="text-base-content/70">{noteLabel(a.name)}</span>{" "}
                  <span className="font-medium">{a.option}</span>
                </span>
              ))}
            </span>
          )}
          {row.criticalIssueId && (
            <span className="badge badge-error gap-1" data-testid="qa-critical">
              <span aria-hidden="true">⚠</span>
              {t("qa.criticalIssue")}
            </span>
          )}
        </span>
        <span className="shrink-0 text-end">
          <span className="block text-4xl font-bold tabular-nums" data-testid="qa-row-progress">
            {t("qa.unitsProgress", { verified: row.verifiedQuantity, quantity: row.quantity })}
          </span>
          <span className="mt-1 block font-semibold">
            <span aria-hidden="true">{done ? "✓ " : "○ "}</span>
            {done ? t("qa.rowVerified") : t("qa.rowNotVerified")}
          </span>
        </span>
      </Button>
      {onReport && (
        <Button
          className="btn-ghost btn-square btn-sm absolute end-2 top-2 text-warning"
          onPress={onReport}
          aria-label={t("issues.reportRow", { name: row.name })}
          data-testid="qa-report"
        >
          <MessageSquareWarning className="size-5" aria-hidden="true" />
        </Button>
      )}
      <RowLots row={row} orderId={orderId} disabled={disabled} />
    </li>
  );
}
