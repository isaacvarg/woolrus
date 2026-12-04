"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * Admin's **Split** (one order) or **Split all** (SPEC-combined-orders "Splitting"), with a reason.
 * The server refuses while the group has a live label. Without `version` (an order's own page),
 * the group's version is read when the dialog opens. With `onClose` it is the dialog alone, open
 * while mounted (opened from a menu).
 */
export function SplitDialog({
  groupId,
  version,
  member,
  label: trigger,
  className = "btn-outline btn-lg",
  onClose,
}: {
  groupId: string;
  version?: number;
  /** The order to split out; absent splits every order. */
  member?: { id: string; number: string };
  /** The button's text, when not the dialog's own (the order page's "Split from group"). */
  label?: string;
  className?: string;
  /** Renders the open dialog without its button; called when it closes. */
  onClose?: () => void;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [openState, setOpenState] = useState(false);
  const open = onClose !== undefined || openState;
  const setOpen = (next: boolean) => (onClose ? !next && onClose() : setOpenState(next));
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const current = useQuery({
    ...orpc.combine.get.queryOptions({ input: { groupId } }),
    enabled: open && version === undefined,
  });
  const expectedVersion = version ?? current.data?.version;

  const split = useMutation({
    mutationFn: () => {
      if (expectedVersion === undefined) throw new Error("combined order not loaded");
      const input = { groupId, expectedVersion, reason: reason.trim() };
      return member
        ? client.combine.split({ ...input, orderId: member.id })
        : client.combine.splitAll(input);
    },
    onMutate: () => setError(null),
    onSuccess: () => {
      toast.success(
        member ? t("combined.splitDone", { number: member.number }) : t("combined.splitAllDone"),
      );
      setOpen(false);
    },
    // Shown in the dialog, so a refusal (a live label, a stale screen) can be read.
    onError: (cause) => setError(errorMessage(cause)),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.combine.key() }),
      ]),
  });

  const label = member ? t("combined.split") : t("combined.splitAll");
  const dialog = (
    <Dialog
      title={
        member ? t("combined.splitTitle", { number: member.number }) : t("combined.splitAllTitle")
      }
      {...(onClose && { isOpen: true, onOpenChange: setOpen })}
    >
      {(close) => (
        <Form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            split.mutate();
          }}
        >
          <p className="text-sm">{member ? t("combined.splitHint") : t("combined.splitAllHint")}</p>
          <TextField
            label={t("order.reason")}
            name="reason"
            isRequired
            maxLength={500}
            validate={(value) => (value.trim() ? null : t("errors.field.required"))}
            value={reason}
            onChange={setReason}
          />
          {error && (
            <p role="alert" className="alert alert-error">
              {error}
            </p>
          )}
          <div className="modal-action">
            <Button className="btn-ghost" onPress={close}>
              {t("order.back")}
            </Button>
            <Button
              type="submit"
              className="btn-warning"
              isPending={split.isPending}
              isDisabled={expectedVersion === undefined}
            >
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
        if (!next) return;
        setReason("");
        setError(null);
      }}
    >
      <Button
        className={className}
        aria-label={member && !trigger ? `${label} #${member.number}` : undefined}
      >
        {trigger ?? label}
      </Button>
      {dialog}
    </DialogTrigger>
  );
}
