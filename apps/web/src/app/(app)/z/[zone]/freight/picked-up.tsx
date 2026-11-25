"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FreightBoardRow } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * **Picked up** for an Admin (SPEC-freight "Picked up"): the carrier collected the pallets. It
 * asks once more, since WooCommerce hears about the order (Completed, BOL as tracking) right after.
 */
export function PickedUp({ row, onDone }: { row: FreightBoardRow; onDone: () => void }) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const pickUp = useMutation({
    mutationFn: () =>
      client.freight.markPickedUp({ orderId: row.orderId, expectedVersion: row.booking.version }),
    onSuccess: () => {
      toast.success(t("pickedUpDone", { number: row.number }));
      onDone();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.freight.key() }),
  });

  return (
    <section aria-label={t("pickedUp")} className="space-y-2 border-base-300 border-t pt-4">
      {confirming ? (
        <>
          <p>{t("pickedUpConfirm", { number: row.number })}</p>
          <div className="flex justify-end gap-2">
            <Button className="btn-ghost" onPress={() => setConfirming(false)}>
              {t("cancel")}
            </Button>
            <Button
              className="btn-success"
              isDisabled={pickUp.isPending}
              onPress={() => pickUp.mutate()}
            >
              {t("markPickedUp")}
            </Button>
          </div>
        </>
      ) : (
        <Button className="btn-success btn-outline" onPress={() => setConfirming(true)}>
          {t("pickedUp")}
        </Button>
      )}
      {pickUp.error && (
        <p role="alert" className="text-error">
          {errorMessage(pickUp.error)}
        </p>
      )}
    </section>
  );
}
