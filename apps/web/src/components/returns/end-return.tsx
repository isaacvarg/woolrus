"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { REFUNDABLE_RETURN_STATUSES, type ReturnView } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ReasonDialog } from "@/components/returns/reason-dialog";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { client, orpc } from "@/lib/orpc";

type Kind = "close" | "reject";

/**
 * **Close without refund** and **Reject** for an inspected return whose refund hasn't started
 * (SPEC-returns `closeReturn`, `rejectReturn`): each asks why; restock lines still go back to stock.
 */
export function EndReturn({ view }: { view: ReturnView }) {
  // After a failed refund it's the way out besides Retry; not while a call is still being sent.
  const sending = view.refunds.some((r) => r.status !== "FAILED" && r.status !== "SUCCEEDED");
  if (!REFUNDABLE_RETURN_STATUSES.includes(view.status) || sending) return null;
  return (
    <div className="ms-auto flex flex-wrap gap-2">
      <EndButton view={view} kind="close" />
      <EndButton view={view} kind="reject" />
    </div>
  );
}

function EndButton({ view, kind }: { view: ReturnView; kind: Kind }) {
  const t = useTranslations(`returns.${kind}`);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const end = useMutation({
    mutationFn: (reason: string) =>
      kind === "close"
        ? client.returns.close({ returnId: view.id, reason })
        : client.returns.reject({ returnId: view.id, reason }),
    onSuccess: () => {
      setOpen(false);
      toast.success(t("done"));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.returns.key() }),
  });
  const restocks = view.lines.some((line) => line.restock);
  return (
    <>
      <Button
        className={`btn-sm btn-outline ${kind === "reject" ? "btn-error" : ""}`}
        onPress={() => {
          end.reset();
          setOpen(true);
        }}
      >
        {t("open")}
      </Button>
      <ReasonDialog
        title={t("title")}
        body={`${t("body")} ${restocks ? t("restocks") : t("restocksNone")}`}
        confirm={t("confirm")}
        keep={t("keep")}
        isOpen={open}
        onOpenChange={setOpen}
        onConfirm={(reason) => end.mutate(reason)}
        isPending={end.isPending}
        error={end.error}
      />
    </>
  );
}
