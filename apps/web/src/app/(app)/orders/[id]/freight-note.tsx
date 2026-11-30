"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FreightBooking } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NoteChangedWarning, NoteText } from "@/components/freight/customer-note";
import { Button, TextAreaField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * A freight order's customer note draft on the order page (SPEC-freight "The customer note
 * draft"). An Admin (`freight.pickup`) can edit it and **Send to customer now**, ahead of pickup;
 * a Scheduler reads it. Nothing shows for an order without an open booking.
 */
export function FreightNote({ orderId, canSend }: { orderId: string; canSend: boolean }) {
  const query = useQuery(orpc.freight.orderBooking.queryOptions({ input: { orderId } }));
  const booking = query.data?.booking;
  if (!booking) return null;
  const open = booking.status === "NEEDS_QUOTE" || booking.status === "BOOKED";
  if (!open && !booking.noteSent) return null;
  // A new version (a booking change, a reset, a save) starts the editor from the stored draft.
  return <FreightNoteCard key={booking.version} booking={booking} canSend={canSend && open} />;
}

function FreightNoteCard({ booking, canSend }: { booking: FreightBooking; canSend: boolean }) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [text, setText] = useState(booking.noteDraft ?? "");
  const input = { orderId: booking.orderId, expectedVersion: booking.version };
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.freight.key() });

  const save = useMutation({
    mutationFn: () => client.freight.updateNoteDraft({ ...input, text }),
    onSuccess: () => toast.success(t("noteSaved")),
    onSettled: refresh,
  });
  const send = useMutation({
    mutationFn: () => client.freight.sendNoteEarly({ ...input, text }),
    onSuccess: () => toast.success(t("sentEarly")),
    onSettled: refresh,
  });
  const error = save.error ?? send.error;
  const busy = save.isPending || send.isPending;

  return (
    <section
      aria-labelledby="freight-note-title"
      className="card space-y-2 bg-base-100 p-4 shadow-sm"
    >
      <h2 id="freight-note-title" className="font-semibold text-lg">
        {t("noteTitle")}
      </h2>
      {booking.noteDraft === null ? (
        <p className="text-base-content/70">{t("noteNone")}</p>
      ) : booking.noteSent || !canSend ? (
        <>
          <NoteText text={booking.noteDraft} labelledBy="freight-note-title" />
          <p className="text-sm text-base-content/70">
            {booking.noteSent ? t("noteAlreadySent") : t("noteAdminSends")}
          </p>
        </>
      ) : (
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
          {error && (
            <p role="alert" className="text-error">
              {errorMessage(error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              className="btn-outline"
              isDisabled={busy || text.trim() === "" || text === booking.noteDraft}
              onPress={() => save.mutate()}
            >
              {t("saveNote")}
            </Button>
            <Button
              className="btn-primary"
              isDisabled={busy || text.trim() === ""}
              onPress={() => send.mutate()}
            >
              {t("sendEarly")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
