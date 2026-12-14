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
import { useErrorMessage, useFieldErrors, useMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { orpc } from "@/lib/orpc";

/** Labels that exist, or may exist, at the provider: the return takes no other. */
const LIVE = new Set(["PURCHASING", "ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"]);
const LABELLABLE = new Set(["APPROVED", "LABEL_SENT"]);

/**
 * The return page's label section (SPEC-returns "Return labels"): when we pay return shipping, an
 * admin picks the box and weight (the order's first package by default), gets rates from the
 * customer to the warehouse, buys one (the cheapest by default) and downloads the PDF to email.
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
      {view.labels.length > 0 && <LabelList labels={view.labels} rma={view.rmaNumber} />}
      {canBuy && <BuyLabel view={view} />}
    </section>
  );
}

function LabelList({ labels, rma }: { labels: ReturnLabelView[]; rma: string }) {
  const t = useTranslations();
  const format = useFormatter();
  const message = useMessage();
  return (
    <ul className="space-y-2">
      {labels.map((label) => (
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
          </div>
          {label.error && <p className="text-error mt-1 text-sm">{message(label.error)}</p>}
          {label.downloadable && (
            <p className="mt-1 text-sm opacity-70">{t("returns.label.emailHint", { rma })}</p>
          )}
        </li>
      ))}
    </ul>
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
  // One key per set of rates: a double press or a retry after a lost answer buys one label.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  const rates = useMutation(
    orpc.returns.rates.mutationOptions({
      onSuccess: (result) => {
        setQuoted(result);
        setRateId(result.rates.find((rate) => rate.cheapest)?.id ?? null);
        setIdempotencyKey(crypto.randomUUID());
      },
    }),
  );
  const buy = useMutation(
    orpc.returns.buyLabel.mutationOptions({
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
          <RadioGroup label={t("returns.label.rates")} value={rateId} onChange={setRateId}>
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
