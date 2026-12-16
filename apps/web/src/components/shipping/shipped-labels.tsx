"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ShippedLabel } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { ReasonDialog } from "@/components/returns/reason-dialog";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { CheckLabelButton } from "./check-label-button";
import { usePackagesLabel } from "./use-boxes-label";

type Asking = { action: "void" | "writeOff"; label: ShippedLabel };

/**
 * A Completed order's live labels, for admins (SPEC-shipping "Void after ship"): Void label (with
 * the manifest it's on), Retry void once the provider refused or didn't answer, and Write off. The
 * order stays Completed. Renders nothing once no label is live.
 */
export function ShippedLabels({ orderId }: { orderId: string }) {
  const t = useTranslations();
  const format = useFormatter();
  const boxes = usePackagesLabel();
  const message = useMessage();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const labels = useQuery(orpc.shipping.shippedLabels.queryOptions({ input: { orderId } }));
  const [asking, setAsking] = useState<Asking | null>(null);

  const refresh = () =>
    Promise.all(
      [orpc.shipping.key(), orpc.orders.key()].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  const voidIt = useMutation({
    mutationFn: (input: { labelId: string; reason: string }) => client.qa.voidLabel(input),
    // Voided or refused: the refreshed row says which.
    onSuccess: () => setAsking(null),
    onSettled: refresh,
  });
  const retry = useMutation({
    mutationFn: (labelId: string) => client.shipping.retryVoid({ labelId }),
    onSuccess: ({ status }) => {
      if (status === "VOIDED") toast.success(t("stuckLabels.retried"));
      else toast.error(t("stuckLabels.stillStuck"));
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: refresh,
  });
  const writeOff = useMutation({
    mutationFn: (input: { labelId: string; reason: string }) =>
      client.shipping.writeOffLabel(input),
    onSuccess: () => {
      setAsking(null);
      toast.success(t("stuckLabels.writtenOff"));
    },
    onSettled: refresh,
  });

  if (!labels.data?.length) return null;

  const ask = (action: Asking["action"], label: ShippedLabel) => {
    (action === "void" ? voidIt : writeOff).reset();
    setAsking({ action, label });
  };
  const manifest = asking?.label.manifest;
  const onManifest = manifest
    ? t("shippedLabels.onManifest", {
        carrier: manifest.carrier,
        // A calendar day, so it's read and shown in UTC.
        date: format.dateTime(new Date(manifest.shipDate), {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }),
      })
    : null;

  return (
    <section
      className="space-y-3 rounded-box bg-base-100 p-4 shadow-sm"
      data-testid="shipped-labels"
    >
      <h2 className="text-xl font-semibold">{t("shippedLabels.title")}</h2>
      <p>{t("shippedLabels.intro")}</p>
      <ul className="divide-y divide-base-300">
        {labels.data.map((label) => (
          <li key={label.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
            <div>
              {boxes(label.packageNumbers)}
              <span className="ms-2 opacity-70">
                {label.carrierCode} {label.serviceCode}
                {label.trackingNumber ? ` · ${label.trackingNumber}` : ""}
              </span>
              {label.status === "PURCHASING" && (
                <p className="text-error text-sm">{t("shippedLabels.unconfirmed")}</p>
              )}
              {(label.status === "VOID_REJECTED" || label.status === "VOID_REQUESTED") && (
                <span className="badge badge-sm badge-warning ms-2">
                  {label.status === "VOID_REJECTED"
                    ? t("stuckLabels.rejected")
                    : t("stuckLabels.requested")}
                </span>
              )}
              {label.status === "VOID_REJECTED" && (
                <p className="text-error text-sm">
                  {label.errorReason
                    ? t("shippedLabels.refused", { reason: label.errorReason })
                    : label.error && message(label.error)}
                </p>
              )}
            </div>
            {label.status !== "PURCHASING" && (
              <div className="flex flex-wrap items-start gap-2">
                {label.status === "ACTIVE" ? (
                  <Button className="btn-outline btn-error" onPress={() => ask("void", label)}>
                    {t("shippedLabels.void")}
                  </Button>
                ) : (
                  <Button
                    className="btn-outline"
                    isPending={retry.isPending && retry.variables === label.id}
                    onPress={() => retry.mutate(label.id)}
                  >
                    {t("stuckLabels.retry")}
                  </Button>
                )}
                <CheckLabelButton orderId={orderId} labelId={label.id} />
                <Button className="btn-outline" onPress={() => ask("writeOff", label)}>
                  {t("stuckLabels.writeOff")}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <ReasonDialog
        title={t("shippedLabels.voidTitle")}
        body={t("shippedLabels.voidBody")}
        warning={onManifest}
        confirm={t("shippedLabels.void")}
        keep={t("shippedLabels.keep")}
        isOpen={asking?.action === "void"}
        onOpenChange={(open) => !open && setAsking(null)}
        onConfirm={(reason) => asking && voidIt.mutate({ labelId: asking.label.id, reason })}
        isPending={voidIt.isPending}
        error={voidIt.error}
      />
      <ReasonDialog
        title={t("stuckLabels.writeOffTitle")}
        body={t("shippedLabels.writeOffBody")}
        confirm={t("stuckLabels.confirm")}
        keep={t("shippedLabels.keep")}
        isOpen={asking?.action === "writeOff"}
        onOpenChange={(open) => !open && setAsking(null)}
        onConfirm={(reason) => asking && writeOff.mutate({ labelId: asking.label.id, reason })}
        isPending={writeOff.isPending}
        error={writeOff.error}
      />
    </section>
  );
}
