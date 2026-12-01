"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { COMBINE_MAX_ORDERS, type OrderListRow, type OrderView } from "@woolrus/contracts";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form, Input, Label, SearchField } from "react-aria-components";
import { useOrderNumbers } from "@/components/combined/combined-badge";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Checkbox, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * Admin's **Combine with…** on a Pending order (SPEC-combined-orders "Combining"): find other
 * Pending orders that aren't combined, tick them, give a reason. The server checks the address,
 * zone and labels, and refuses with the reason.
 */
export function CombineDialog({ order }: { order: OrderView }) {
  const t = useTranslations();
  const list = useOrderNumbers();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<OrderListRow[]>([]);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const candidates = useQuery({
    ...orpc.orders.list.queryOptions({
      input: {
        search: search.trim() || undefined,
        statuses: ["PENDING"],
        combined: false,
        sort: "orderedAt",
        dir: "asc",
        pageSize: 20,
      },
      placeholderData: keepPreviousData,
    }),
    enabled: open,
  });
  const rows = (candidates.data?.rows ?? []).filter((row) => row.id !== order.id);
  // Ticked orders stay listed while the search changes.
  const shown = [...picked.filter((p) => !rows.some((r) => r.id === p.id)), ...rows];

  const combine = useMutation({
    mutationFn: () =>
      client.combine.combine({
        orders: [order, ...picked].map((o) => ({ id: o.id, expectedVersion: o.version })),
        reason: reason.trim(),
      }),
    onMutate: () => setError(null),
    onSuccess: (group) => {
      toast.success(t("combined.done", { numbers: list(group.members.map((m) => m.number)) }));
      setOpen(false);
      router.push(`/orders/combined/${group.id}`);
    },
    // Shown in the dialog, so the reason (another address, a label) can be read and fixed.
    onError: (cause) => setError(errorMessage(cause)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
  });

  const label = t("order.actions.combine");
  return (
    <DialogTrigger
      isOpen={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setSearch("");
        setPicked([]);
        setError(null);
        setReason(t("combined.defaultReason"));
      }}
    >
      <Button className="btn-outline btn-lg">{label}</Button>
      <Dialog title={t("combined.dialogTitle")}>
        {(close) => (
          <Form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (picked.length > 0) combine.mutate();
            }}
          >
            <p className="text-sm">{t("combined.dialogHint")}</p>
            <SearchField value={search} onChange={setSearch} className="fieldset">
              <Label className="fieldset-legend">{t("combined.find")}</Label>
              <Input
                className="input w-full"
                placeholder={t("combined.findPlaceholder")}
                maxLength={100}
              />
            </SearchField>
            <div className="max-h-64 overflow-y-auto rounded-box border border-base-300 px-3">
              {candidates.isSuccess && shown.length === 0 && (
                <p className="py-2 opacity-70">{t("combined.noMatches")}</p>
              )}
              {shown.map((row) => {
                const isSelected = picked.some((p) => p.id === row.id);
                return (
                  <Checkbox
                    key={row.id}
                    isSelected={isSelected}
                    // One more than the group can hold is left for the server to refuse.
                    isDisabled={!isSelected && picked.length + 1 >= COMBINE_MAX_ORDERS}
                    onChange={(on) =>
                      setPicked((current) =>
                        on ? [...current, row] : current.filter((p) => p.id !== row.id),
                      )
                    }
                  >
                    <span className="font-semibold">#{row.number}</span>
                    <span className="opacity-70">
                      {row.piiRedacted ? t("order.customerRemoved") : row.customerName}
                    </span>
                  </Checkbox>
                );
              })}
            </div>
            <p className="text-sm" aria-live="polite">
              {t("combined.selected", { count: picked.length })}
            </p>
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
                className="btn-primary"
                isPending={combine.isPending}
                isDisabled={picked.length === 0}
              >
                {t("combined.submit")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
