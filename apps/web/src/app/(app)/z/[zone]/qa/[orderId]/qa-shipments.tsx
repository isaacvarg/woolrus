"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { type QaPlan, type QaShipment, type QaView, RateSelectionReason } from "@woolrus/contracts";
import { Boxes, LoaderCircle } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { useBoxesLabel } from "@/components/shipping/use-boxes-label";
import { Dialog } from "@/components/ui/dialog";
import { Button, SelectField, TextField } from "@/components/ui/fields";
import { money } from "@/lib/money";
import { client, orpc } from "@/lib/orpc";
import { RateChoice, useQaRefetch } from "./qa-rates";

// The order's shipments (SPEC-shipment-plans "UI"): how the boxes are grouped into labels, the
// total and the saving against one label per box. Change lists every grouping, cheapest first.

const liveLabel = (shipment: QaShipment) =>
  shipment.label !== null &&
  shipment.label.status !== "PURCHASE_FAILED" &&
  shipment.label.status !== "VOIDED";

export function ShipmentsPanel({ view, disabled }: { view: QaView; disabled: boolean }) {
  const t = useTranslations();
  const format = useFormatter();
  const boxes = useBoxesLabel();
  const [changing, setChanging] = useState(false);
  const orderId = view.order.id;
  const { shipments } = view;
  const totalCents = shipments.reduce((sum, s) => sum + s.selectedRate.amountCents, 0);
  const anyLive = shipments.some(liveLabel);
  const saving =
    view.oneLabelPerBoxCents !== null && !anyLive ? view.oneLabelPerBoxCents - totalCents : 0;
  return (
    <section
      className="space-y-3 rounded-box bg-base-100 p-4 shadow-sm"
      aria-label={t("qa.plans.title")}
      data-testid="qa-shipments"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold">
          {t("qa.plans.title")}
          {shipments.length > 0 && (
            <span className="ms-2 font-normal" data-testid="qa-shipments-summary">
              {t("qa.plans.summary", {
                count: shipments.length,
                total: money(format, totalCents),
              })}
              {saving > 0 && (
                <span className="badge badge-success ms-2" data-testid="qa-shipments-saving">
                  {t("qa.plans.saving", { amount: money(format, saving) })}
                </span>
              )}
            </span>
          )}
        </h2>
        <Button
          className="btn-outline btn-sm"
          // Plans cover only the boxes without a live label: a partly bought order regroups the rest.
          isDisabled={disabled || (shipments.length > 0 && shipments.every(liveLabel))}
          onPress={() => setChanging(true)}
          data-testid="qa-plan-change"
        >
          {t("qa.plans.change")}
        </Button>
      </div>
      {view.plansStatus === "FETCHING" && (
        <p
          role="status"
          className="flex items-center gap-2 text-sm"
          data-testid="qa-plans-fetching"
        >
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          {t("qa.plans.fetching")}
        </p>
      )}
      {shipments.length === 0 ? (
        <p className="text-sm opacity-70">{t("qa.noRates")}</p>
      ) : (
        <ul className="grid gap-2">
          {shipments.map((shipment) => (
            <li
              key={shipment.rateSetId}
              className="grid gap-2 rounded-box bg-base-200 p-3 sm:grid-cols-[minmax(8rem,auto)_1fr] sm:items-center"
              data-testid="qa-shipment"
              data-key={shipment.key}
            >
              <span className="flex items-center gap-2 font-semibold">
                <Boxes className="size-5 shrink-0" aria-hidden="true" />
                {boxes(shipment.packageNumbers)}
              </span>
              <RateChoice
                orderId={orderId}
                rateSetId={shipment.rateSetId}
                rates={shipment.rates}
                selectedRate={shipment.selectedRate}
                title={t("qa.plans.ratesFor", { boxes: boxes(shipment.packageNumbers) })}
                locked={disabled || liveLabel(shipment)}
                chipTestId="qa-shipment-rate"
              />
            </li>
          ))}
        </ul>
      )}
      {view.planReason && (
        <p className="text-sm" data-testid="qa-plan-reason">
          {t("qa.drawerReason", {
            reason:
              view.planReason.reason === "OTHER" && view.planReason.note
                ? view.planReason.note
                : t(`qa.reasons.${view.planReason.reason}`),
          })}
        </p>
      )}
      {changing && <PlansDialog orderId={orderId} onClose={() => setChanging(false)} />}
    </section>
  );
}

const noReason = "NONE";

/**
 * Every grouping, cheapest first. Picking the cheapest selects it at once; a dearer one asks for
 * an optional reason first, as a dearer rate does.
 */
function PlansDialog({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const t = useTranslations();
  const format = useFormatter();
  const settle = useQaRefetch(orderId);
  // Not kept once the dialog closes: a plan or rate chosen since would show a stale "Current".
  const plans = useQuery({ ...orpc.qa.listPlans.queryOptions({ input: { orderId } }), gcTime: 0 });
  const [picked, setPicked] = useState<QaPlan | null>(null);
  const [reason, setReason] = useState<RateSelectionReason | null>(null);
  const [note, setNote] = useState("");
  const select = useMutation({
    mutationFn: (input: { plan: QaPlan; reason?: RateSelectionReason; note?: string }) =>
      client.qa.selectPlan({
        orderId,
        rateSetIds: input.plan.rateSetIds,
        ...(input.reason && { reason: input.reason }),
        ...(input.note && { note: input.note }),
      }),
    ...settle,
    onSuccess: (result) => {
      settle.onSuccess(result);
      onClose();
    },
  });
  const cheapest = plans.data?.plans.find((p) => p.cheapest);
  const options = [
    { id: noReason, label: t("qa.reasonNone") },
    ...RateSelectionReason.options.map((id) => ({ id, label: t(`qa.reasons.${id}`) })),
  ];
  return (
    <Dialog
      title={t("qa.plans.dialogTitle")}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {(close) =>
        picked ? (
          <div className="space-y-3" data-testid="qa-plan-reason-step">
            <PlanSummary plan={picked} />
            {cheapest && (
              <p className="text-sm">
                {t("qa.plans.dearer", {
                  amount: money(format, picked.totalCents - cheapest.totalCents),
                })}
              </p>
            )}
            <SelectField
              label={t("qa.plans.reasonLabel")}
              options={options}
              value={reason ?? noReason}
              onChange={(key) => {
                const next =
                  key === noReason || key === null ? null : RateSelectionReason.parse(key);
                setReason(next);
                if (next !== "OTHER") setNote("");
              }}
            />
            {reason === "OTHER" && (
              <TextField
                label={t("qa.reasonNote")}
                value={note}
                onChange={setNote}
                maxLength={200}
              />
            )}
            <div className="flex justify-end gap-2">
              <Button className="btn-ghost" onPress={() => setPicked(null)}>
                {t("qa.plans.back")}
              </Button>
              <Button
                className="btn-primary"
                isDisabled={select.isPending}
                data-testid="qa-plan-confirm"
                onPress={() =>
                  select.mutate({
                    plan: picked,
                    ...(reason && { reason }),
                    ...(reason === "OTHER" && note.trim() && { note: note.trim() }),
                  })
                }
              >
                {t("qa.plans.use")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {plans.isPending ? (
              <p className="flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                {t("qa.plans.loading")}
              </p>
            ) : (
              <ul
                className="grid gap-2"
                aria-label={t("qa.plans.dialogTitle")}
                data-testid="qa-plans"
              >
                {(plans.data?.plans ?? []).map((plan) => (
                  <li key={plan.rateSetIds.join()}>
                    <Button
                      isDisabled={select.isPending}
                      aria-pressed={plan.selected}
                      data-testid="qa-plan"
                      data-selected={plan.selected}
                      data-keys={plan.shipments.map((s) => s.key).join(" ")}
                      onPress={() => {
                        if (plan.selected) return close();
                        if (plan.cheapest) return select.mutate({ plan });
                        setReason(null);
                        setNote("");
                        setPicked(plan);
                      }}
                      className={`h-auto min-h-14 w-full flex-nowrap items-center justify-between gap-3 whitespace-normal rounded-box border-2 px-3 py-2 text-start font-normal ${
                        plan.selected
                          ? "border-primary bg-primary/10"
                          : "border-base-300 bg-base-100"
                      }`}
                    >
                      <PlanSummary plan={plan} />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex justify-end">
              <Button className="btn-ghost" onPress={close}>
                {t("qa.ratesClose")}
              </Button>
            </div>
          </>
        )
      }
    </Dialog>
  );
}

/** A plan's labels, its shipments and its total, with what it is (cheapest, one per box, current). */
function PlanSummary({ plan }: { plan: QaPlan }) {
  const t = useTranslations();
  const format = useFormatter();
  const boxes = useBoxesLabel();
  return (
    <span className="flex w-full items-start justify-between gap-3">
      <span className="min-w-0 grow space-y-0.5">
        <span className="flex flex-wrap gap-1">
          <span className="font-semibold">
            {t("qa.plans.labels", { count: plan.shipments.length })}
          </span>
          {plan.cheapest && <span className="badge badge-success">{t("qa.plans.cheapest")}</span>}
          {plan.oneLabelPerBox && (
            <span className="badge badge-outline">{t("qa.plans.onePerBox")}</span>
          )}
          {plan.selected && <span className="badge badge-primary">{t("qa.plans.current")}</span>}
        </span>
        {plan.shipments.map((s) => (
          <span key={s.rateSetId} className="block text-sm wrap-anywhere">
            {t("qa.plans.shipmentLine", {
              boxes: boxes(s.packageNumbers),
              service: s.serviceName,
              price: money(format, s.amountCents),
            })}
          </span>
        ))}
      </span>
      <span className="shrink-0 font-bold tabular-nums">{money(format, plan.totalCents)}</span>
    </span>
  );
}

/** "Ships with Box 2" on a package card whose box shares a label. */
export function ShipsWithChip({ view, packageId }: { view: QaView; packageId: string }) {
  const t = useTranslations();
  const boxes = useBoxesLabel();
  const shipment = view.shipments.find((s) => s.packageIds.includes(packageId));
  if (!shipment || shipment.packageIds.length < 2) return null;
  const others = shipment.packageNumbers.filter((_, i) => shipment.packageIds[i] !== packageId);
  return (
    <span className="badge badge-info badge-lg gap-1" data-testid="qa-ships-with">
      <Boxes className="size-4" aria-hidden="true" />
      {t("qa.plans.shipsWith", { boxes: boxes(others) })}
    </span>
  );
}
