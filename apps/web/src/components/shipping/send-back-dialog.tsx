"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReopenShippedInput } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { Form } from "react-aria-components";
import { Dialog } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";
import { ShippedLabels } from "./shipped-labels";
import { useBoxesLabel } from "./use-boxes-label";

type Target = ReopenShippedInput["to"];
const targets: readonly Target[] = ["QA", "PACKING"];

/**
 * Void labels and send back (SPEC-shipping "Void after ship"): an admin picks QA or Packing and says
 * why, seeing which labels will be voided. When a label stays live the order stays Completed and the
 * dialog stays open with Retry void and Write off for it; sending it back again then goes through.
 * Open while mounted, so any screen holding a Completed order can show it.
 */
export function SendBackDialog({
  order,
  onClose,
}: {
  /** `combined`: the lead holds a combined order's labels, and the whole group is sent back. */
  order: {
    id: string;
    number: string;
    version: number;
    combined: { leadOrderId: string; numbers: string[] } | null;
  };
  onClose: () => void;
}) {
  const t = useTranslations();
  const boxes = useBoxesLabel();
  const message = useMessage();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const owner = order.combined?.leadOrderId ?? order.id;
  const labels = useQuery(orpc.shipping.shippedLabels.queryOptions({ input: { orderId: owner } }));
  const [to, setTo] = useState<Target | null>(null);
  const [reason, setReason] = useState("");
  // One key until the server answers, so a lost response isn't run twice; a refusal needs a new one.
  const key = useRef<string | null>(null);

  const sendBack = useMutation({
    mutationFn: (target: Target) => {
      key.current ??= randomUUID();
      return client.shipping.reopenShippedOrder({
        orderId: order.id,
        expectedVersion: order.version,
        to: target,
        reason: reason.trim(),
        idempotencyKey: key.current,
      });
    },
    onSuccess: ({ reopened }, target) => {
      key.current = null;
      if (!reopened) return;
      toast.success(t("order.moved", { number: order.number, status: t(`status.${target}`) }));
      onClose();
    },
    onSettled: () =>
      Promise.all(
        [orpc.shipping.key(), orpc.orders.key()].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
  });

  const live = labels.data ?? [];
  // Never confirmed as bought: it can't be voided, and the order stays where it is until it's settled.
  const unconfirmed = live.filter((l) => l.status === "PURCHASING");
  const voidable = live.filter((l) => l.status !== "PURCHASING");
  const blocked = (sendBack.data?.blocked ?? []).filter((b) =>
    live.some((l) => l.id === b.labelId),
  );

  return (
    <Dialog title={t("sendBack.title")} isOpen onOpenChange={(open) => !open && onClose()}>
      {(close) => (
        <div className="space-y-4">
          {blocked.length > 0 ? (
            <>
              <div role="alert" className="alert alert-warning flex-col items-start">
                <p>{t("sendBack.stillLive")}</p>
                <ul className="list-disc ps-6">
                  {blocked.map((b) => (
                    <li key={b.labelId}>
                      {boxes(live.find((l) => l.id === b.labelId)?.packageNumbers ?? [])}
                      {b.error && `: ${message(b.error)}`}
                    </li>
                  ))}
                </ul>
              </div>
              <ShippedLabels orderId={owner} />
            </>
          ) : (
            voidable.length > 0 && (
              <div>
                <p>{t("sendBack.willVoid")}</p>
                <ul className="list-disc ps-6" data-testid="send-back-labels">
                  {voidable.map((l) => (
                    <li key={l.id}>
                      {boxes(l.packageNumbers)}
                      <span className="ms-2 opacity-70">
                        {l.carrierCode} {l.serviceCode}
                        {l.trackingNumber ? ` · ${l.trackingNumber}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )
          )}
          {blocked.length === 0 &&
            unconfirmed.map((l) => (
              <p key={l.id} role="alert" className="alert alert-warning">
                {boxes(l.packageNumbers)}: {t("shippedLabels.unconfirmed")}
              </p>
            ))}
          {labels.data && live.length === 0 && <p>{t("sendBack.noneLive")}</p>}
          {order.combined && (
            <p>{t("sendBack.combined", { numbers: order.combined.numbers.join(", ") })}</p>
          )}
          <p>{t("sendBack.store")}</p>
          <Form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (to) sendBack.mutate(to);
            }}
          >
            <RadioGroup
              label={t("sendBack.to")}
              name="to"
              isRequired
              value={to}
              onChange={(value) => setTo(value as Target)}
            >
              {targets.map((target) => (
                <Radio key={target} value={target}>
                  {t(`status.${target}`)}
                </Radio>
              ))}
            </RadioGroup>
            <TextField
              label={t("order.reason")}
              name="reason"
              isRequired
              maxLength={500}
              validate={(value) => (value.trim() ? null : t("errors.field.required"))}
              value={reason}
              onChange={setReason}
            />
            {sendBack.error && (
              <p role="alert" className="text-error">
                {errorMessage(sendBack.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("order.back")}
              </Button>
              <Button type="submit" className="btn-error" isPending={sendBack.isPending}>
                {t("sendBack.confirm")}
              </Button>
            </div>
          </Form>
        </div>
      )}
    </Dialog>
  );
}
