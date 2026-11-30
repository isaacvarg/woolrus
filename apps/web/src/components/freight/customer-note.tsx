"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FreightBooking } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

// The freight customer note draft (SPEC-freight "The customer note draft"), shared by the Picked up
// dialog on the Freight board and the order page's Send early.

/** The draft as the customer will read it, line breaks kept. */
export function NoteText({ text, labelledBy }: { text: string; labelledBy?: string }) {
  return (
    <output
      aria-labelledby={labelledBy}
      className="block whitespace-pre-wrap rounded-box bg-base-200 p-3 text-sm"
      data-testid="freight-note-text"
    >
      {text}
    </output>
  );
}

/**
 * The warning shown when an Admin edited the draft and the booking changed since: the edit no
 * longer follows the carrier, BOL, pickup date or pallets. **Reset to template** renders it again.
 */
export function NoteChangedWarning({
  booking,
  onReset,
}: {
  booking: FreightBooking;
  onReset: (booking: FreightBooking) => void;
}) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const reset = useMutation({
    mutationFn: () =>
      client.freight.resetNoteDraft({
        orderId: booking.orderId,
        expectedVersion: booking.version,
      }),
    onSuccess: onReset,
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.freight.key() }),
  });
  if (!booking.noteChangedSinceEdit) return null;
  return (
    <div role="alert" className="alert alert-warning flex-wrap">
      <span>{t("noteChanged")}</span>
      <Button className="btn-sm" isDisabled={reset.isPending} onPress={() => reset.mutate()}>
        {t("resetNote")}
      </Button>
      {reset.error && <span className="text-error">{errorMessage(reset.error)}</span>}
    </div>
  );
}
