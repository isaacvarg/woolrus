"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, TextField } from "@/components/ui/fields";
import { orpc } from "@/lib/orpc";

/**
 * Admin's **Move to zone** (SPEC-zones "Moving an order"): any other unarchived zone, with a
 * reason. The server works out where the order lands and refuses what can't move. With `onClose`
 * it is the dialog alone, open while mounted (opened from a menu).
 */
export function MoveZoneDialog({
  currentZoneId,
  isPending,
  onClose,
  onSubmit,
}: {
  currentZoneId: string;
  isPending: boolean;
  /** Renders the open dialog without its button; called when it closes. */
  onClose?: () => void;
  onSubmit: (
    input: { zoneId: string; zoneName: string; reason: string },
    close: () => void,
  ) => void;
}) {
  const t = useTranslations();
  const [reason, setReason] = useState("");
  const [zoneId, setZoneId] = useState<string | null>(null);
  const [openState, setOpen] = useState(false);
  const open = onClose !== undefined || openState;
  const zones = useQuery({
    ...orpc.zones.list.queryOptions({ input: { includeArchived: false } }),
    enabled: open,
  });
  const choices = (zones.data ?? []).filter((zone) => zone.id !== currentZoneId);
  const label = t("order.actions.moveZone");

  const dialog = (
    <Dialog
      title={t("order.moveZoneTitle")}
      {...(onClose && { isOpen: true, onOpenChange: (next: boolean) => !next && onClose() })}
    >
      {(close) => (
        <Form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            const zone = choices.find((z) => z.id === zoneId);
            if (zone)
              onSubmit({ zoneId: zone.id, zoneName: zone.name, reason: reason.trim() }, close);
          }}
        >
          <p className="text-sm">{t("order.moveZoneHint")}</p>
          <RadioGroup
            label={t("order.newZone")}
            name="zoneId"
            isRequired
            value={zoneId}
            onChange={setZoneId}
          >
            {choices.map((zone) => (
              <Radio key={zone.id} value={zone.id}>
                {zone.name}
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
          <div className="modal-action">
            <Button className="btn-ghost" onPress={close}>
              {t("order.back")}
            </Button>
            <Button type="submit" className="btn-primary" isPending={isPending}>
              {label}
            </Button>
          </div>
        </Form>
      )}
    </Dialog>
  );
  if (onClose) return dialog;
  return (
    <DialogTrigger
      isOpen={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) return;
        setReason("");
        setZoneId(null);
      }}
    >
      <Button className="btn-outline btn-lg">{label}</Button>
      {dialog}
    </DialogTrigger>
  );
}
