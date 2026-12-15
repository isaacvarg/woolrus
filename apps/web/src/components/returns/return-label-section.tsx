"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RETURN_PARCEL_MAX_OZ,
  type ReturnLabelView,
  type ReturnRates,
  type ReturnView,
} from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Button, NumberField, Radio, RadioGroup, SelectField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { errorData, useErrorMessage, useFieldErrors, useMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { client, orpc } from "@/lib/orpc";
import { ReasonDialog } from "./reason-dialog";

/** Labels that exist, or may exist, at the provider: the return takes no other. */
const LIVE = new Set(["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"]);
const LABELLABLE = new Set(["APPROVED", "LABEL_SENT"]);
/** Labels an admin may ask the provider to void (again, after a refusal or no answer). */
const VOIDABLE = new Set(["ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"]);
/** Labels the provider wouldn't void, or never answered for: an admin may write them off. */
const STUCK = new Set(["VOID_REQUESTED", "VOID_REJECTED"]);
/** Purchase errors that leave the label unsettled: a retry with the same key settles it. */
const UNSETTLED = new Set(["errors.qa.purchaseUnknown", "errors.returns.labelInProgress"]);
/** A purchase nobody could confirm: once the provider has none, an admin releases it. */
const unknown = (label: ReturnLabelView) =>
  label.status === "PURCHASING" && label.error === "errors.qa.purchaseUnknown";

/**
 * The return page's label section (SPEC-returns "Return labels"): when we pay return shipping, an
 * admin picks the box and weight (the order's first package by default), gets rates from the
 * customer to the warehouse, buys one (the cheapest by default) and downloads the PDF to email.
 * An unused label is voided (kept as Voided); one the provider won't void can be written off.
 */
export function ReturnLabelSection({ view }: { view: ReturnView }) {
  const t = useTranslations();
  const live = view.labels.some((label) => LIVE.has(label.status));
  const canBuy = !live && LABELLABLE.has(view.status);
  if (view.labels.length === 0 && !canBuy) return null;

  return (
    <section aria-labelledby="return-label" className="space-y-3" data-testid="return-label">
      <h2 id="return-label" className="text-lg font-semibold">
        {t("returns.label.title")}
      </h2>
      {view.labels.length > 0 && <LabelList view={view} />}
      {canBuy && <BuyLabel view={view} />}
    </section>
  );
}

function LabelList({ view }: { view: ReturnView }) {
  const t = useTranslations();
  const format = useFormatter();
  const message = useMessage();
  const queryClient = useQueryClient();
  const rma = view.rmaNumber;
  const [voiding, setVoiding] = useState<ReturnLabelView | null>(null);
  const [writingOff, setWritingOff] = useState<ReturnLabelView | null>(null);
  const [releasing, setReleasing] = useState<ReturnLabelView | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.returns.key() });
  const voidLabel = useMutation({
    mutationFn: ({ labelId, reason }: { labelId: string; reason: string }) =>
      client.returns.voidLabel({ returnId: view.id, labelId, reason }),
    onSuccess: (result, { labelId }) => {
      setVoiding(null);
      const status = result.labels.find((label) => label.id === labelId)?.status;
      if (status === "VOIDED") toast.success(t("returns.label.voided"));
      else toast.error(t("returns.label.stillRefused"));
    },
    onSettled: refresh,
  });
  const writeOff = useMutation({
    mutationFn: ({ labelId, reason }: { labelId: string; reason: string }) =>
      client.shipping.writeOffLabel({ labelId, reason }),
    onSuccess: () => {
      setWritingOff(null);
      toast.success(t("returns.label.writtenOff"));
    },
    onSettled: refresh,
  });
  const release = useMutation({
    mutationFn: ({ labelId, reason }: { labelId: string; reason: string }) =>
      client.returns.markLabelNotBought({ returnId: view.id, labelId, reason }),
    onSuccess: () => {
      setReleasing(null);
      toast.success(t("returns.label.markedNotBought"));
    },
    onSettled: refresh,
  });

  return (
    <>
      <ul className="space-y-2">
        {view.labels.map((label) => (
          <li
            key={label.id}
            className="rounded-box border border-base-300 p-3"
            data-testid="return-label-row"
          >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="badge">{t(`returns.label.labelStatus.${label.status}`)}</span>
              <span className="font-semibold">
                {label.carrierCode} · {label.serviceCode}
              </span>
              {label.trackingNumber && (
                <span>
                  {t("returns.label.tracking")}:{" "}
                  <span className="font-mono">{label.trackingNumber}</span>
                </span>
              )}
              {label.costCents !== null && (
                <span>
                  {t("returns.label.cost")}: {money(format, label.costCents, label.currency)}
                </span>
              )}
              {label.downloadable && (
                <a
                  className="btn btn-sm btn-outline"
                  href={`/api/return-labels/${label.id}`}
                  download
                >
                  {t("returns.label.download")}
                </a>
              )}
              {VOIDABLE.has(label.status) && (
                <Button
                  className="btn-sm btn-outline btn-error"
                  onPress={() => {
                    voidLabel.reset();
                    setVoiding(label);
                  }}
                >
                  {t("returns.label.void")}
                </Button>
              )}
              {STUCK.has(label.status) && (
                <Button
                  className="btn-sm btn-outline"
                  onPress={() => {
                    writeOff.reset();
                    setWritingOff(label);
                  }}
                >
                  {t("returns.label.writeOff")}
                </Button>
              )}
              {unknown(label) && (
                <Button
                  className="btn-sm btn-outline"
                  onPress={() => {
                    release.reset();
                    setReleasing(label);
                  }}
                >
                  {t("returns.label.notBought")}
                </Button>
              )}
            </div>
            {label.error && <p className="text-error mt-1 text-sm">{message(label.error)}</p>}
            {label.downloadable && (
              <p className="mt-1 text-sm opacity-70">{t("returns.label.emailHint", { rma })}</p>
            )}
          </li>
        ))}
      </ul>
      <ReasonDialog
        title={t("returns.label.voidTitle")}
        body={t("returns.label.voidBody")}
        confirm={t("returns.label.voidConfirm")}
        keep={t("returns.label.keep")}
        isOpen={voiding !== null}
        onOpenChange={(open) => !open && setVoiding(null)}
        onConfirm={(reason) => voiding && voidLabel.mutate({ labelId: voiding.id, reason })}
        isPending={voidLabel.isPending}
        error={voidLabel.error}
      />
      <ReasonDialog
        title={t("returns.label.writeOffTitle")}
        body={t("returns.label.writeOffBody")}
        confirm={t("returns.label.writeOffConfirm")}
        keep={t("returns.label.keep")}
        isOpen={writingOff !== null}
        onOpenChange={(open) => !open && setWritingOff(null)}
        onConfirm={(reason) => writingOff && writeOff.mutate({ labelId: writingOff.id, reason })}
        isPending={writeOff.isPending}
        error={writeOff.error}
      />
      <ReasonDialog
        title={t("returns.label.notBoughtTitle")}
        body={t("returns.label.notBoughtBody", { rma })}
        confirm={t("returns.label.notBoughtConfirm")}
        keep={t("returns.label.keep")}
        isOpen={releasing !== null}
        onOpenChange={(open) => !open && setReleasing(null)}
        onConfirm={(reason) => releasing && release.mutate({ labelId: releasing.id, reason })}
        isPending={release.isPending}
        error={release.error}
      />
    </>
  );
}

function BuyLabel({ view }: { view: ReturnView }) {
  const t = useTranslations();
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const queryClient = useQueryClient();
  const boxes = useQuery(orpc.boxes.list.queryOptions({ input: { includeArchived: false } }));
  const [boxId, setBoxId] = useState<string | null>(view.parcelDefault?.boxId ?? null);
  const [weightOz, setWeightOz] = useState<number>(view.parcelDefault?.weightOz ?? Number.NaN);
  const [quoted, setQuoted] = useState<ReturnRates | null>(null);
  const [rateId, setRateId] = useState<string | null>(null);
  // One key per purchase: a double press or a retry after a lost answer buys one label. A new key
  // for new rates, another rate, or after the provider refused (that label is done).
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const newKey = () => setIdempotencyKey(crypto.randomUUID());
  const pick = (id: string | null) => {
    if (id !== rateId) newKey();
    setRateId(id);
  };

  const rates = useMutation(
    orpc.returns.rates.mutationOptions({
      onSuccess: (result) => {
        setQuoted(result);
        setRateId(result.rates.find((rate) => rate.cheapest)?.id ?? null);
        newKey();
      },
    }),
  );
  const buy = useMutation(
    orpc.returns.buyLabel.mutationOptions({
      onError: (cause) => {
        // Not settled yet (no answer, still buying, outcome unknown): the same key settles it.
        const key = errorData(cause)?.messageKey;
        if (typeof key === "string" && !UNSETTLED.has(key)) newKey();
      },
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.returns.key() }),
    }),
  );

  const options = (boxes.data ?? []).map((box) => ({ id: box.id, label: box.name }));
  const error = rates.error ?? buy.error;

  return (
    <div className="space-y-3">
      <Form
        className="flex flex-wrap items-end gap-3"
        validationErrors={rates.error ? fieldErrors(rates.error) : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (!boxId || Number.isNaN(weightOz)) return;
          setQuoted(null);
          buy.reset();
          rates.mutate({ returnId: view.id, boxId, weightOz });
        }}
      >
        <div className="min-w-48">
          <SelectField
            label={t("returns.label.box")}
            name="boxId"
            options={options}
            selectedKey={boxId}
            onSelectionChange={(key) => setBoxId(key === null ? null : String(key))}
            isRequired
          />
        </div>
        <div className="w-36">
          <NumberField
            label={t("returns.label.weight")}
            name="weightOz"
            minValue={0.1}
            maxValue={RETURN_PARCEL_MAX_OZ}
            value={weightOz}
            onChange={setWeightOz}
            isRequired
          />
        </div>
        <Button type="submit" className="btn-outline" isPending={rates.isPending}>
          {rates.isPending ? t("returns.label.fetching") : t("returns.label.getRates")}
        </Button>
      </Form>

      {error && (
        <p role="alert" className="text-error">
          {errorMessage(error)}
        </p>
      )}

      {quoted && quoted.rates.length === 0 && <p>{t("returns.label.noRates")}</p>}
      {quoted && quoted.rates.length > 0 && (
        <div className="space-y-3">
          <RadioGroup label={t("returns.label.rates")} value={rateId} onChange={pick}>
            <div className="flex flex-col">
              {quoted.rates.map((rate) => (
                <Radio key={rate.id} value={rate.id}>
                  <span>
                    {rate.serviceName} — {money(format, rate.amountCents, rate.currency)}
                    {rate.deliveryDays !== null &&
                      ` · ${t("returns.label.days", { count: rate.deliveryDays })}`}
                    {rate.cheapest && (
                      <span className="badge badge-success badge-sm ms-2">
                        {t("returns.label.cheapest")}
                      </span>
                    )}
                  </span>
                </Radio>
              ))}
            </div>
          </RadioGroup>
          <Button
            isDisabled={!rateId}
            isPending={buy.isPending}
            onPress={() => {
              if (rateId) buy.mutate({ returnId: view.id, rateId, idempotencyKey });
            }}
          >
            {buy.isPending ? t("returns.label.buying") : t("returns.label.buy")}
          </Button>
        </div>
      )}
    </div>
  );
}
