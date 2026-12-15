"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  OUR_FAULT_ISSUE_TYPES,
  PREPAID_REASON_MAX,
  type QualityIssueView,
  RETURN_REASON_MAX,
  type ReturnableLine,
  type ReturnView,
} from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form, type ModalOverlayProps } from "react-aria-components";
import { Dialog } from "@/components/ui/dialog";
import { Button, Checkbox, NumberField, TextAreaField, TextField } from "@/components/ui/fields";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

/**
 * Start return (SPEC-returns "UI"): the order's store lines with how many of each come back, the
 * reason, and **We pay return shipping** with its reason. On success it shows the RMA number to copy
 * into the reply to the customer. Mount it with `isOpen`; it starts fresh each time it opens.
 * Started from a customer-reported `issue`, it fills the issue's line and reason, ticks **We pay
 * return shipping** for our-fault types, and links the return to the issue; all can be changed.
 */
export function StartReturnDialog({
  orderId,
  lines,
  issue,
  ...overlay
}: Omit<ModalOverlayProps, "children"> & {
  orderId: string;
  lines: ReturnableLine[];
  issue?: QualityIssueView;
}) {
  const t = useTranslations();
  return (
    <Dialog title={t("returns.start.title")} {...overlay}>
      {(close) => <StartReturnForm orderId={orderId} lines={lines} issue={issue} close={close} />}
    </Dialog>
  );
}

function StartReturnForm({
  orderId,
  lines,
  issue,
  close,
}: {
  orderId: string;
  lines: ReturnableLine[];
  issue?: QualityIssueView;
  close: () => void;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const queryClient = useQueryClient();
  // One key per opening: a double submit or a retry after a lost response opens one return.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const returnable = lines.filter((line) => line.returnableQuantity > 0);
  const [quantities, setQuantities] = useState<Record<string, number>>(() => {
    // The issue's line, or a single item (the usual case), is chosen in full.
    const line =
      returnable.find((l) => l.orderItemId === issue?.orderItemId) ??
      (returnable.length === 1 ? returnable[0] : undefined);
    return line ? { [line.orderItemId]: line.returnableQuantity } : {};
  });
  const ourFault = issue ? OUR_FAULT_ISSUE_TYPES.has(issue.type) : false;
  const [reason, setReason] = useState(() =>
    (issue?.description ?? "").trim().slice(0, RETURN_REASON_MAX),
  );
  const [prepaid, setPrepaid] = useState(ourFault);
  const [prepaidReason, setPrepaidReason] = useState(() =>
    issue && ourFault
      ? t("returns.start.ourFault", { type: t(`issues.types.${issue.type}`) }).slice(
          0,
          PREPAID_REASON_MAX,
        )
      : "",
  );
  const [started, setStarted] = useState<ReturnView | null>(null);

  const chosen = returnable
    .map((line) => ({ orderItemId: line.orderItemId, quantity: quantities[line.orderItemId] ?? 0 }))
    .filter((line) => line.quantity > 0);

  const start = useMutation(
    orpc.returns.start.mutationOptions({
      onSuccess: async (view) => {
        setStarted(view);
        await Promise.all(
          [orpc.returns.key(), orpc.orders.key()].map((queryKey) =>
            queryClient.invalidateQueries({ queryKey }),
          ),
        );
      },
    }),
  );

  if (started) return <Started view={started} close={close} />;

  return (
    <Form
      className="space-y-4"
      validationErrors={start.error ? fieldErrors(start.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        if (chosen.length === 0) return;
        start.mutate({
          orderId,
          issueId: issue?.id,
          idempotencyKey,
          lines: chosen,
          reason: reason.trim(),
          prepaidLabel: prepaid,
          prepaidReason: prepaid ? prepaidReason.trim() : undefined,
        });
      }}
    >
      {returnable.length === 0 ? (
        <p>{t("returns.start.nothingReturnable")}</p>
      ) : (
        <fieldset className="space-y-2">
          <legend className="fieldset-legend">{t("returns.start.lines")}</legend>
          {returnable.map((line) => (
            <div key={line.orderItemId} data-testid="return-line">
              <NumberField
                label={line.name}
                description={t("returns.start.returnable", { count: line.returnableQuantity })}
                minValue={0}
                maxValue={line.returnableQuantity}
                step={1}
                value={quantities[line.orderItemId] ?? 0}
                onChange={(value) =>
                  setQuantities((current) => ({
                    ...current,
                    [line.orderItemId]: Number.isNaN(value) ? 0 : value,
                  }))
                }
              />
            </div>
          ))}
          {chosen.length === 0 && (
            <p className="text-sm opacity-70">{t("returns.start.chooseOne")}</p>
          )}
        </fieldset>
      )}

      <TextAreaField
        label={t("returns.start.reason")}
        name="reason"
        rows={2}
        isRequired
        maxLength={RETURN_REASON_MAX}
        validate={(value) => (value.trim() ? null : t("errors.field.required"))}
        value={reason}
        onChange={setReason}
      />

      <Checkbox isSelected={prepaid} onChange={setPrepaid}>
        {t("returns.start.prepaid")}
      </Checkbox>
      {prepaid && (
        <TextField
          label={t("returns.start.prepaidReason")}
          description={t("returns.start.prepaidHint")}
          name="prepaidReason"
          isRequired
          maxLength={PREPAID_REASON_MAX}
          validate={(value) => (value.trim() ? null : t("errors.field.required"))}
          value={prepaidReason}
          onChange={setPrepaidReason}
        />
      )}

      {start.error && Object.keys(fieldErrors(start.error)).length === 0 && (
        <p role="alert" className="text-error">
          {errorMessage(start.error)}
        </p>
      )}

      <div className="modal-action">
        <Button className="btn-ghost" onPress={close}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" isPending={start.isPending} isDisabled={chosen.length === 0}>
          {t("returns.start.confirm")}
        </Button>
      </div>
    </Form>
  );
}

/** The RMA number, to copy into the reply to the customer. */
function Started({ view, close }: { view: ReturnView; close: () => void }) {
  const t = useTranslations();
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-4">
      <p>{t("returns.start.done")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="rounded bg-base-200 px-3 py-2 text-2xl font-bold" data-testid="rma-number">
          {view.rmaNumber}
        </code>
        <Button
          className="btn-outline btn-sm"
          onPress={async () => {
            await navigator.clipboard.writeText(view.rmaNumber);
            setCopied(true);
          }}
        >
          {t("returns.start.copy")}
        </Button>
        <span role="status" className="text-sm text-success">
          {copied ? t("returns.start.copied") : ""}
        </span>
      </div>
      <p className="text-sm opacity-70">
        {t("returns.start.instructions", { rma: view.rmaNumber })}
      </p>
      <div className="modal-action">
        <Button onPress={close}>{t("returns.start.close")}</Button>
      </div>
    </div>
  );
}
