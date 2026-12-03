"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  COMBINE_MAX_ORDERS,
  type OrderListRow,
  type OrderView,
  type WorkflowStatus,
} from "@woolrus/contracts";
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

/** Open orders can be combined at any stage; the server refuses one with a live label. */
const combinable: WorkflowStatus[] = ["PENDING", "PICKING", "PACKING", "QA", "READY"];

/**
 * Admin's **Combine with…** on an order, or **Add orders…** to a combined order
 * (SPEC-combined-orders "Combining"): find other open orders that aren't combined, tick them, give
 * a reason. The server checks the address, zone and labels, and refuses with the reason. `order`
 * alone forms a new combined order, unless it is already in one; `group` adds to that one. With
 * `onClose` it is the dialog alone, open while mounted (opened from a menu).
 */
export function CombineDialog({
  order,
  group: target,
  onClose,
}: {
  order?: OrderView;
  group?: { id: string; version: number; size: number };
  /** Renders the open dialog without its button; called when it closes. */
  onClose?: () => void;
}) {
  const t = useTranslations();
  const list = useOrderNumbers();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [openState, setOpenState] = useState(false);
  const open = onClose !== undefined || openState;
  const setOpen = (next: boolean) => (onClose ? !next && onClose() : setOpenState(next));
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<OrderListRow[]>([]);
  const [reason, setReason] = useState(() => t("combined.defaultReason"));
  const [error, setError] = useState<string | null>(null);

  // A member's page adds to its combined order, whose version the dialog reads when it opens.
  const groupId = target?.id ?? order?.combined?.groupId;
  const current = useQuery({
    ...orpc.combine.get.queryOptions({ input: { groupId: groupId ?? "" } }),
    enabled: open && !target && groupId !== undefined,
  });
  const group = target ?? (current.data && { ...current.data, size: current.data.members.length });
  const size = groupId ? (group?.size ?? COMBINE_MAX_ORDERS) : 1;

  const candidates = useQuery({
    ...orpc.orders.list.queryOptions({
      input: {
        search: search.trim() || undefined,
        statuses: combinable,
        combined: false,
        sort: "orderedAt",
        dir: "asc",
        pageSize: 20,
      },
      placeholderData: keepPreviousData,
    }),
    enabled: open,
  });
  const rows = (candidates.data?.rows ?? []).filter((row) => row.id !== order?.id);
  // Ticked orders stay listed while the search changes.
  const shown = [...picked.filter((p) => !rows.some((r) => r.id === p.id)), ...rows];
  // Sent with the freshest version listed, so a retry after a refused, stale combine isn't refused
  // again for the versions ticked before the refetch.
  const latest = picked.map((p) => rows.find((r) => r.id === p.id) ?? p);

  const combine = useMutation({
    mutationFn: () => {
      const versioned = (o: { id: string; version: number }) => ({
        id: o.id,
        expectedVersion: o.version,
      });
      if (groupId) {
        if (!group) throw new Error("combined order not loaded");
        return client.combine.combine({
          orders: latest.map(versioned),
          group: { id: groupId, expectedVersion: group.version },
          reason: reason.trim(),
        });
      }
      return client.combine.combine({
        orders: [...(order ? [order] : []), ...latest].map(versioned),
        reason: reason.trim(),
      });
    },
    onMutate: () => setError(null),
    onSuccess: (saved) => {
      toast.success(
        groupId
          ? t("combined.addDone", { numbers: list(picked.map((p) => p.number)) })
          : t("combined.done", { numbers: list(saved.members.map((m) => m.number)) }),
      );
      setOpen(false);
      router.push(`/orders/combined/${saved.id}`);
    },
    // Shown in the dialog, so the reason (another address, a label) can be read and fixed.
    onError: (cause) => setError(errorMessage(cause)),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.combine.key() }),
      ]),
  });

  // A combined order that won't load leaves nothing to add to: say why rather than just disable.
  const shownError = error ?? (current.isError ? errorMessage(current.error) : null);
  const label = groupId ? t("order.actions.addOrders") : t("order.actions.combine");
  const dialog = (
    <Dialog
      title={groupId ? t("combined.addTitle") : t("combined.dialogTitle")}
      {...(onClose && { isOpen: true, onOpenChange: setOpen })}
    >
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
                  isDisabled={!isSelected && picked.length + size >= COMBINE_MAX_ORDERS}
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
          {shownError && (
            <p role="alert" className="alert alert-error">
              {shownError}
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
              isDisabled={picked.length === 0 || (groupId !== undefined && !group)}
            >
              {groupId ? t("combined.addSubmit") : t("combined.submit")}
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
        setSearch("");
        setPicked([]);
        setError(null);
        setReason(t("combined.defaultReason"));
      }}
    >
      <Button className="btn-outline btn-lg">{label}</Button>
      {dialog}
    </DialogTrigger>
  );
}
