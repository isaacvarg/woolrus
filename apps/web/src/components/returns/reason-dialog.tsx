"use client";

import { RETURN_REASON_MAX } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button, TextAreaField } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";

/**
 * A confirmation that asks why (SPEC-returns "Return page": each action "with a reason and
 * confirmation"). The error stays in the dialog so the admin can try again or back out.
 */
export function ReasonDialog({
  title,
  body,
  warning,
  confirm,
  keep,
  isOpen,
  onOpenChange,
  onConfirm,
  isPending,
  error,
}: {
  title: string;
  body: string;
  /** Something to weigh before confirming, set apart from the body. */
  warning?: string | null;
  confirm: string;
  keep: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (reason: string) => void;
  isPending: boolean;
  error: unknown;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [reason, setReason] = useState("");

  return (
    <Dialog
      title={title}
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) setReason("");
        onOpenChange(open);
      }}
    >
      {(close) => (
        <>
          <p>{body}</p>
          {warning && <p className="alert alert-warning">{warning}</p>}
          <TextAreaField
            label={t("returns.label.reason")}
            value={reason}
            onChange={setReason}
            maxLength={RETURN_REASON_MAX}
            isRequired
          />
          {error != null && (
            <p role="alert" className="text-error">
              {errorMessage(error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button onPress={close}>{keep}</Button>
            <Button
              className="btn-error"
              isDisabled={!reason.trim()}
              isPending={isPending}
              onPress={() => onConfirm(reason.trim())}
            >
              {confirm}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
