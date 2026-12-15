"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * Check at <provider> for one label (SPEC-shipping "Check at provider"), with the answer under the
 * button. Renders nothing unless the server lists the label as checkable: live, at a status where
 * the viewer may void it, and from a provider with a lookup. A voided label usually leaves the list
 * it's in, so that answer is a toast.
 */
export function CheckLabelButton({
  orderId,
  labelId,
  className = "btn-outline",
}: {
  orderId: string;
  labelId: string;
  className?: string;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const checkable = useQuery({
    ...orpc.shipping.checkableLabels.queryOptions({ input: { orderId } }),
    retry: false,
  });
  const found = checkable.data?.find((l) => l.labelId === labelId);
  const provider = found ? t(`settings.shipping.names.${found.provider}`) : "";
  const check = useMutation({
    mutationFn: () => client.shipping.checkLabelAtProvider({ labelId }),
    onSuccess: ({ providerStatus }) => {
      if (providerStatus === "voided") toast.success(t("checkLabel.voided", { provider }));
    },
    onSettled: () =>
      Promise.all(
        [orpc.shipping.key(), orpc.orders.key(), orpc.qa.key()].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
  });

  if (!found) return null;
  return (
    <div className="flex max-w-xs flex-col items-start gap-1">
      <Button className={className} isPending={check.isPending} onPress={() => check.mutate()}>
        {t("checkLabel.check", { provider })}
      </Button>
      <div role="status" className="text-sm" data-testid="check-label-result">
        {check.data?.providerStatus === "active" && t("checkLabel.active", { provider })}
        {check.error && <span className="text-error">{errorMessage(check.error)}</span>}
      </div>
    </div>
  );
}
