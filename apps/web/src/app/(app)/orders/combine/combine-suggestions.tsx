"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CombineSuggestion } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { useOrderNumbers } from "@/components/combined/combined-badge";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

/**
 * The Combine suggestions list (SPEC-combined-orders "Address key and suggestions"): each set of
 * orders to the same address, its warnings, and Combine (or Add) and Dismiss.
 */
export function CombineSuggestions() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const suggestions = useQuery(orpc.combine.suggestions.queryOptions());

  if (suggestions.isPending) return <p>{t("common.loading")}</p>;
  if (suggestions.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(suggestions.error)}
      </p>
    );
  }
  if (suggestions.data.length === 0) {
    return <p className="opacity-70">{t("combined.suggestions.empty")}</p>;
  }
  return (
    <ul className="space-y-4" data-testid="combine-suggestions">
      {suggestions.data.map((suggestion) => (
        <li key={suggestion.orders.map((o) => o.id).join("|")}>
          <SuggestionCard suggestion={suggestion} />
        </li>
      ))}
    </ul>
  );
}

function SuggestionCard({ suggestion }: { suggestion: CombineSuggestion }) {
  const t = useTranslations();
  const format = useFormatter();
  const list = useOrderNumbers();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const { group, orders, warnings } = suggestion;
  const joining = orders.filter((o) => !o.inGroup);
  const title = group
    ? t("combined.suggestions.addTitle", {
        numbers: list(joining.map((o) => o.number)),
        lead: group.leadNumber,
      })
    : t("combined.suggestions.combineTitle", { numbers: list(orders.map((o) => o.number)) });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.combine.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
    ]);
  const dismiss = useMutation({
    mutationFn: () => client.combine.dismiss({ orderIds: orders.map((o) => o.id) }),
    onSuccess: () => toast.success(t("combined.suggestions.dismissed")),
    onError: (cause) => toast.error(errorMessage(cause)),
    onSettled: refresh,
  });

  return (
    <article
      className="card bg-base-100 shadow-sm"
      aria-label={title}
      data-testid="combine-suggestion"
    >
      <div className="card-body gap-3">
        <h2 className="card-title">{title}</h2>
        {warnings.length > 0 && (
          <ul className="space-y-1">
            {warnings.map((warning) => (
              <li key={warning} className="alert alert-warning py-2">
                {t(`combined.suggestions.warnings.${warning}`)}
              </li>
            ))}
          </ul>
        )}
        <div className="overflow-x-auto">
          <table className="table text-base">
            <thead>
              <tr>
                <th>{t("combined.number")}</th>
                <th>{t("queue.customer")}</th>
                <th>{t("orders.status")}</th>
                <th>{t("combined.items")}</th>
                <th>{t("combined.suggestions.ordered")}</th>
                <th>{t("combined.suggestions.shippingMethod")}</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.id} className="h-12">
                  <td className="font-semibold whitespace-nowrap">
                    <Link href={`/orders/${order.id}`} className="link link-hover">
                      #{order.number}
                    </Link>
                    {order.inGroup && (
                      <span className="badge badge-secondary ms-2">{t("combined.badge")}</span>
                    )}
                  </td>
                  <td>
                    {order.piiRedacted ? (
                      <span className="italic opacity-70">{t("order.customerRemoved")}</span>
                    ) : (
                      order.customerName
                    )}
                  </td>
                  <td>{t(`status.${order.status}`)}</td>
                  <td className="tabular-nums">{order.itemCount}</td>
                  <td className="whitespace-nowrap">
                    {format.dateTime(order.orderedAt, { dateStyle: "medium", timeStyle: "short" })}
                  </td>
                  <td>{order.shippingMethod ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card-actions justify-end">
          <Button
            className="btn-ghost"
            isPending={dismiss.isPending}
            onPress={() => dismiss.mutate()}
          >
            {t("combined.suggestions.dismiss")}
          </Button>
          <CombineSuggestionDialog suggestion={suggestion} title={title} onDone={refresh} />
        </div>
      </div>
    </article>
  );
}

/** Combine or Add, with a reason (prefilled "Same address"). */
function CombineSuggestionDialog({
  suggestion,
  title,
  onDone,
}: {
  suggestion: CombineSuggestion;
  title: string;
  onDone: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const list = useOrderNumbers();
  const errorMessage = useErrorMessage();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { group, orders } = suggestion;

  const combine = useMutation({
    mutationFn: () =>
      client.combine.combine({
        orders: orders
          .filter((o) => !o.inGroup)
          .map((o) => ({ id: o.id, expectedVersion: o.version })),
        ...(group ? { group: { id: group.id, expectedVersion: group.version } } : {}),
        reason: reason.trim(),
      }),
    onMutate: () => setError(null),
    onSuccess: (combined) => {
      toast.success(
        group
          ? t("combined.addDone", {
              numbers: list(orders.filter((o) => !o.inGroup).map((o) => o.number)),
            })
          : t("combined.done", { numbers: list(combined.members.map((m) => m.number)) }),
      );
      setOpen(false);
    },
    // Shown in the dialog: the orders may have moved on since the list was loaded.
    onError: (cause) => setError(errorMessage(cause)),
    onSettled: onDone,
  });

  const label = group ? t("combined.suggestions.add") : t("combined.submit");
  return (
    <DialogTrigger
      isOpen={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        setError(null);
        setReason(t("combined.defaultReason"));
      }}
    >
      <Button className="btn-primary">{label}</Button>
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              combine.mutate();
            }}
          >
            <p className="text-sm">{t("combined.dialogHint")}</p>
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
              <Button type="submit" className="btn-primary" isPending={combine.isPending}>
                {label}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
