"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FreightBoardRow, FreightNoteMode } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NoteChangedWarning, NoteText } from "@/components/freight/customer-note";
import { Button, TextAreaField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * **Picked up** for an Admin (SPEC-freight "Picked up"): the carrier collected the pallets. It
 * asks once more, since WooCommerce hears about the order (Completed, BOL as tracking) right after,
 * and settles the customer note by `Settings.freightNoteMode`:
 * - `ASK`: the draft in an editor, with **Mark picked up and send** or **without a note**;
 * - `AUTO`: the draft read-only, sent with **Mark picked up**.
 * No draft (no template), or a note already sent early, leaves just **Mark picked up**.
 */
export function PickedUp({
  row,
  noteMode,
  onDone,
}: {
  row: FreightBoardRow;
  noteMode: FreightNoteMode;
  onDone: () => void;
}) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const { booking } = row;
  const [confirming, setConfirming] = useState(false);
  const [text, setText] = useState(booking.noteDraft ?? "");

  const pickUp = useMutation({
    mutationFn: (send: boolean) =>
      client.freight.markPickedUp({
        orderId: row.orderId,
        expectedVersion: booking.version,
        note: noteMode === "ASK" && send ? { send, text } : { send },
      }),
    onSuccess: () => {
      toast.success(t("pickedUpDone", { number: row.number }));
      onDone();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.freight.key() }),
  });

  const hasNote = booking.noteDraft !== null && !booking.noteSent;
  const ask = hasNote && noteMode === "ASK";

  if (!confirming) {
    return (
      <section aria-label={t("pickedUp")} className="border-base-300 border-t pt-4">
        <Button className="btn-success btn-outline" onPress={() => setConfirming(true)}>
          {t("pickedUp")}
        </Button>
      </section>
    );
  }
  return (
    <section aria-label={t("pickedUp")} className="space-y-3 border-base-300 border-t pt-4">
      <p>{t("pickedUpConfirm", { number: row.number })}</p>
      {booking.noteSent ? (
        <p className="text-base-content/70">{t("noteAlreadySent")}</p>
      ) : booking.noteDraft === null ? (
        <p className="text-base-content/70">{t("noteNone")}</p>
      ) : ask ? (
        <>
          <NoteChangedWarning booking={booking} onReset={(b) => setText(b.noteDraft ?? "")} />
          <TextAreaField
            label={t("noteTitle")}
            name="note"
            rows={8}
            maxLength={5000}
            value={text}
            onChange={setText}
          />
        </>
      ) : (
        <div className="space-y-1">
          <h3 id="picked-up-note" className="font-medium">
            {t("noteTitle")}
          </h3>
          <NoteText text={booking.noteDraft} labelledBy="picked-up-note" />
          <p className="text-sm text-base-content/70">{t("noteAutoHint")}</p>
        </div>
      )}
      {pickUp.error && (
        <p role="alert" className="text-error">
          {errorMessage(pickUp.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="btn-ghost" onPress={() => setConfirming(false)}>
          {t("cancel")}
        </Button>
        {ask ? (
          <>
            <Button
              className="btn-outline"
              isDisabled={pickUp.isPending}
              onPress={() => pickUp.mutate(false)}
            >
              {t("markPickedUpWithoutNote")}
            </Button>
            <Button
              className="btn-success"
              isDisabled={pickUp.isPending || text.trim() === ""}
              onPress={() => pickUp.mutate(true)}
            >
              {t("markPickedUpAndSend")}
            </Button>
          </>
        ) : (
          <Button
            className="btn-success"
            isDisabled={pickUp.isPending}
            onPress={() => pickUp.mutate(hasNote)}
          >
            {t("markPickedUp")}
          </Button>
        )}
      </div>
    </section>
  );
}
