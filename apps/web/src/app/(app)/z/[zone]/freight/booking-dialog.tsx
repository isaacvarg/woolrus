"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FreightBoardRow, FreightNoteMode } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { NoteText } from "@/components/freight/customer-note";
import { Dialog } from "@/components/ui/dialog";
import { Button, NumberField, SelectField, TextAreaField, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { PickedUp } from "./picked-up";
import { useFreightUnits } from "./units";

/**
 * A board row opened: its pallets, **Print invoice**, and the booking form. Booking needs a
 * carrier, the cost and the BOL; a booked order can be edited until it is picked up. An Admin
 * also gets **Picked up** once it is booked; a Scheduler sees the customer note draft read-only.
 */
export function BookingDialog({
  row,
  noteMode,
  canPickUp = false,
  onClose,
}: {
  row: FreightBoardRow;
  noteMode: FreightNoteMode;
  canPickUp?: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const queryClient = useQueryClient();
  const { pounds, dims } = useFreightUnits();
  const { booking } = row;
  const carriers = useQuery(
    orpc.freightCarriers.list.queryOptions({ input: { includeArchived: false } }),
  );
  const [form, setForm] = useState({
    carrierId: booking.carrier?.id ?? null,
    cost: booking.costCents === null ? Number.NaN : booking.costCents / 100,
    bolNumber: booking.bolNumber ?? "",
    pickupDate: booking.pickupDate ?? "",
    quoteRef: booking.quoteRef ?? "",
    schedulerNotes: booking.schedulerNotes ?? "",
  });
  const edit = (patch: Partial<typeof form>) => setForm((current) => ({ ...current, ...patch }));

  // An archived carrier stays selectable on the booking that already has it.
  const options = [
    ...(carriers.data ?? []).map((c) => ({ id: c.id, label: c.name })),
    ...(booking.carrier?.archived
      ? [{ id: booking.carrier.id, label: t("archivedCarrier", { name: booking.carrier.name }) }]
      : []),
  ];

  const save = useMutation({
    mutationFn: () =>
      client.freight.book({
        orderId: row.orderId,
        expectedVersion: booking.version,
        carrierId: form.carrierId ?? "",
        costCents: Math.round(form.cost * 100),
        bolNumber: form.bolNumber,
        pickupDate: form.pickupDate || null,
        quoteRef: form.quoteRef,
        schedulerNotes: form.schedulerNotes,
      }),
    onSuccess: () => {
      toast.success(t("booked", { number: row.number }));
      onClose();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.freight.key() }),
  });

  const booked = booking.status === "BOOKED" && !booking.requoteNeeded;

  return (
    <Dialog
      title={t("dialogTitle", { number: row.number })}
      isOpen
      onOpenChange={(isOpen) => !isOpen && onClose()}
    >
      {(close) => (
        <div className="space-y-4">
          <div className="space-y-1">
            <p className="font-medium">
              {row.customerName}
              {row.company && <span className="text-base-content/70"> · {row.company}</span>}
            </p>
            <p className="text-sm">{[row.city, row.state].filter(Boolean).join(", ")}</p>
          </div>
          <section aria-label={t("pallets")}>
            <h3 className="font-semibold">
              {t("palletCount", { count: row.pallets.length })} · {pounds(row.totalWeightOz)}
            </h3>
            <ul className="text-sm" data-testid="booking-pallets">
              {row.pallets.map((p) => (
                <li key={p.id}>
                  {t("palletLine", { number: p.number, dims: dims(p), weight: pounds(p.weightOz) })}
                </li>
              ))}
            </ul>
          </section>
          <a
            href={`/print/orders/${row.orderId}/invoice?print=1`}
            target="_blank"
            rel="noopener"
            className="btn btn-outline btn-sm"
          >
            {t("printInvoice")}
          </a>
          <Form
            className="space-y-2"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate();
            }}
          >
            <SelectField
              label={t("carrier")}
              name="carrierId"
              isRequired
              // An empty list doesn't open: wait for the carriers.
              isDisabled={carriers.isPending}
              placeholder={t("chooseCarrier")}
              selectedKey={form.carrierId}
              onSelectionChange={(id) => edit({ carrierId: id === null ? null : String(id) })}
              options={options}
            />
            <NumberField
              label={t("costLabel", { currency: booking.currency })}
              name="costCents"
              isRequired
              minValue={0}
              formatOptions={{ style: "currency", currency: booking.currency }}
              value={form.cost}
              onChange={(cost) => edit({ cost })}
            />
            <TextField
              label={t("bol")}
              name="bolNumber"
              isRequired
              maxLength={80}
              value={form.bolNumber}
              onChange={(bolNumber) => edit({ bolNumber })}
            />
            <TextField
              label={t("pickupDateOptional")}
              name="pickupDate"
              type="date"
              value={form.pickupDate}
              onChange={(pickupDate) => edit({ pickupDate })}
            />
            <TextField
              label={t("quoteRef")}
              name="quoteRef"
              maxLength={200}
              value={form.quoteRef}
              onChange={(quoteRef) => edit({ quoteRef })}
            />
            <TextAreaField
              label={t("schedulerNotes")}
              description={t("schedulerNotesHint")}
              name="schedulerNotes"
              rows={2}
              maxLength={2000}
              value={form.schedulerNotes}
              onChange={(schedulerNotes) => edit({ schedulerNotes })}
            />
            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button className="btn-ghost" onPress={close}>
                {t("cancel")}
              </Button>
              <Button type="submit" isDisabled={save.isPending}>
                {booked ? t("saveBooking") : t("book")}
              </Button>
            </div>
          </Form>
          {!canPickUp && booking.noteDraft !== null && (
            <section aria-labelledby="booking-note" className="space-y-1">
              <h3 id="booking-note" className="font-semibold">
                {t("noteTitle")}
              </h3>
              <NoteText text={booking.noteDraft} labelledBy="booking-note" />
              {!booking.noteSent && (
                <p className="text-sm text-base-content/70">{t("noteAdminSends")}</p>
              )}
            </section>
          )}
          {canPickUp && booked && <PickedUp row={row} noteMode={noteMode} onDone={onClose} />}
        </div>
      )}
    </Dialog>
  );
}
