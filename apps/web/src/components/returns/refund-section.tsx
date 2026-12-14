"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  REFUNDABLE_RETURN_STATUSES,
  RETURN_REASON_MAX,
  type RefundProposal,
  type ReturnView,
  WITHOUT_RETURN_STATUSES,
} from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button, NumberField, TextAreaField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * The return's refunds (SPEC-returns "Return page"): **Refund** on an inspected return, and each
 * WooCommerce call with its state once the refund is sent.
 */
export function RefundSection({ view, canManage }: { view: ReturnView; canManage: boolean }) {
  const t = useTranslations("returns.refund");
  const format = useFormatter();
  const message = useMessage();
  const [open, setOpen] = useState(false);
  const canRefund =
    canManage && REFUNDABLE_RETURN_STATUSES.includes(view.status) && view.refunds.length === 0;
  if (!canRefund && view.refunds.length === 0) return null;
  const money = (cents: number) =>
    format.number(cents / 100, { style: "currency", currency: "USD" });

  return (
    <section aria-labelledby="return-refunds" className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="return-refunds" className="text-lg font-semibold">
          {t("title")}
        </h2>
        {canRefund && (
          <Button className="btn-primary min-h-12" onPress={() => setOpen(true)}>
            {t("open")}
          </Button>
        )}
      </div>
      {view.refunds.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>{t("call")}</th>
              <th className="text-end">{t("amount")}</th>
              <th>{t("restock")}</th>
              <th>{t("state")}</th>
            </tr>
          </thead>
          <tbody>
            {view.refunds.map((refund) => (
              <tr key={refund.id} data-testid="return-refund">
                <td>{t("callNumber", { seq: refund.seq, count: view.refunds.length })}</td>
                <td className="text-end tabular-nums">{money(refund.amountCents)}</td>
                <td>{refund.restockItems ? t("restockYes") : t("restockNo")}</td>
                <td>
                  {t(`status.${refund.status}`)}
                  {refund.error && (
                    <span className="block text-error">{message(refund.error)}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canRefund && <RefundDialog view={view} isOpen={open} onOpenChange={setOpen} />}
    </section>
  );
}

/**
 * **Refund without return** on a return whose parcel hasn't come (SPEC-returns
 * `refundWithoutReturn`): the refund dialog with every line's full price, nothing restocked.
 */
export function RefundWithoutReturn({ view }: { view: ReturnView }) {
  const t = useTranslations("returns.withoutReturn");
  const [open, setOpen] = useState(false);
  if (!WITHOUT_RETURN_STATUSES.includes(view.status) || view.refunds.length > 0) return null;
  return (
    <>
      <Button className="btn-sm btn-outline" onPress={() => setOpen(true)}>
        {t("open")}
      </Button>
      <RefundDialog view={view} isOpen={open} onOpenChange={setOpen} withoutReturn />
    </>
  );
}

function RefundDialog({
  view,
  isOpen,
  onOpenChange,
  withoutReturn = false,
}: {
  view: ReturnView;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  withoutReturn?: boolean;
}) {
  const t = useTranslations("returns.refund");
  const tw = useTranslations("returns.withoutReturn");
  const errorMessage = useErrorMessage();
  const proposal = useQuery({
    ...orpc.returns.refundProposal.queryOptions({
      input: { returnId: view.id, ...(withoutReturn && { kind: "withoutReturn" as const }) },
    }),
    enabled: isOpen,
  });
  return (
    <Dialog
      title={
        withoutReturn
          ? tw("dialogTitle", { rma: view.rmaNumber })
          : t("dialogTitle", { rma: view.rmaNumber })
      }
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      {(close) =>
        proposal.error ? (
          <p role="alert" className="text-error">
            {errorMessage(proposal.error)}
          </p>
        ) : proposal.data ? (
          <RefundForm
            view={view}
            proposal={proposal.data}
            close={close}
            withoutReturn={withoutReturn}
          />
        ) : (
          <p>{t("loading")}</p>
        )
      }
    </Dialog>
  );
}

/** Dollars in the fields, cents everywhere else. */
const toCents = (dollars: number) => (Number.isFinite(dollars) ? Math.round(dollars * 100) : 0);

function RefundForm({
  view,
  proposal,
  close,
  withoutReturn,
}: {
  view: ReturnView;
  proposal: RefundProposal;
  close: () => void;
  withoutReturn: boolean;
}) {
  const t = useTranslations("returns.refund");
  const tw = useTranslations("returns.withoutReturn");
  const tr = useTranslations("returns");
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [amounts, setAmounts] = useState(() =>
    Object.fromEntries(proposal.lines.map((line) => [line.returnItemId, line.proposedCents / 100])),
  );
  const [shipping, setShipping] = useState(0);
  const [reason, setReason] = useState("");
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const currency = { style: "currency", currency: proposal.currency } as const;
  const money = (cents: number) => format.number(cents / 100, currency);

  const lines = proposal.lines.map((line) => ({
    returnItemId: line.returnItemId,
    amountCents: Math.min(toCents(amounts[line.returnItemId] ?? 0), line.proposedCents),
  }));
  const shippingCents = Math.min(toCents(shipping), proposal.shippingMaxCents);
  const total = lines.reduce((sum, line) => sum + line.amountCents, 0) + shippingCents;
  const restocked = proposal.lines.filter((line) => line.restock);

  const refund = useMutation({
    mutationFn: () => {
      const input = {
        returnId: view.id,
        lines,
        shippingCents,
        reason: reason.trim(),
        idempotencyKey,
      };
      return withoutReturn
        ? client.returns.refundWithoutReturn(input)
        : client.returns.refund(input);
    },
    onSuccess: () => {
      close();
      toast.success(t("sent"));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.returns.key() }),
  });

  return (
    <>
      {withoutReturn && <p>{tw("body")}</p>}
      <ul className="space-y-1">
        {proposal.lines.map((line) => (
          <li key={line.returnItemId} className="grid grid-cols-[1fr_10rem] items-end gap-3">
            <div className="pb-3">
              <div className="font-medium">
                {line.quantity} × {line.name}
              </div>
              <div className="text-sm text-base-content/70">
                {line.condition ? tr(`condition.${line.condition}`) : tr("page.noCondition")}
                {" · "}
                {line.restock ? t("restockLine") : t("noRestockLine")}
              </div>
            </div>
            <NumberField
              label={t("lineAmount", { max: money(line.proposedCents) })}
              minValue={0}
              maxValue={line.proposedCents / 100}
              formatOptions={currency}
              value={amounts[line.returnItemId]}
              onChange={(value) => setAmounts((a) => ({ ...a, [line.returnItemId]: value }))}
            />
          </li>
        ))}
      </ul>
      {proposal.shippingMaxCents > 0 && (
        <NumberField
          label={t("shipping", { max: money(proposal.shippingMaxCents) })}
          minValue={0}
          maxValue={proposal.shippingMaxCents / 100}
          formatOptions={currency}
          value={shipping}
          onChange={setShipping}
        />
      )}
      <p className="text-lg font-semibold" data-testid="refund-total">
        {t("total", { total: money(total) })}
      </p>
      <p>
        {restocked.length > 0
          ? t("restocks", { lines: restocked.map((line) => line.name).join(", ") })
          : t("restocksNone")}
      </p>
      <p className="text-sm text-base-content/70">{t("through")}</p>
      <TextAreaField
        label={t("reason")}
        description={t("reasonHint")}
        value={reason}
        onChange={setReason}
        maxLength={RETURN_REASON_MAX}
        isRequired
      />
      {refund.error != null && (
        <p role="alert" className="text-error">
          {errorMessage(refund.error)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button onPress={close}>{t("keep")}</Button>
        <Button
          className="btn-primary"
          isDisabled={!reason.trim()}
          isPending={refund.isPending}
          onPress={() => refund.mutate()}
        >
          {t("confirm", { total: money(total) })}
        </Button>
      </div>
    </>
  );
}
