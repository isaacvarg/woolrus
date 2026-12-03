"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AddInsertInput, KitItem, OrderLine } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import {
  Button,
  NumberField,
  Radio,
  RadioGroup,
  SelectField,
  TextField,
} from "@/components/ui/fields";
import { Menu, MenuItem } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { ItemLabel, ItemSearch } from "../../settings/kits/kits-manager";

// Inserts by hand on the order page (SPEC-inserts "UI"): an Admin removes an inserted line nobody
// has worked, with a reason, or adds a kit or product to a Pending order.

/** The pick and pack screens show the same lines, so they refetch too. */
function useRefreshOrder() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all(
      [orpc.orders.key(), orpc.picking.key(), orpc.packing.key()].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
}

/** The inserted line's menu: **Remove…**, with a reason. Shown only while the line is untouched. */
export function InsertLineMenu({
  orderId,
  orderVersion,
  line,
}: {
  orderId: string;
  orderVersion: number;
  line: Pick<OrderLine, "id" | "name">;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const refresh = useRefreshOrder();
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState("");

  const remove = useMutation({
    mutationFn: () =>
      client.orders.removeInsert({
        id: orderId,
        lineId: line.id,
        expectedVersion: orderVersion,
        reason: reason.trim(),
      }),
    onSuccess: () => {
      toast.success(t("order.inserts.removed", { name: line.name }));
      setRemoving(false);
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: refresh,
  });

  return (
    <>
      <Menu label={t("order.inserts.menu", { name: line.name })} trigger="⋯">
        <MenuItem
          danger
          onAction={() => {
            setReason("");
            setRemoving(true);
          }}
        >
          {t("order.inserts.remove")}
        </MenuItem>
      </Menu>
      {removing && (
        <Dialog
          title={t("order.inserts.removeTitle", { name: line.name })}
          isOpen
          onOpenChange={(open) => !open && setRemoving(false)}
        >
          {(close) => (
            <Form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                remove.mutate();
              }}
            >
              <p className="text-sm">{t("order.inserts.removeHint")}</p>
              <TextField
                label={t("order.reason")}
                name="reason"
                isRequired
                maxLength={500}
                validate={(value) => (value.trim() ? null : t("errors.field.required"))}
                value={reason}
                onChange={setReason}
                autoFocus
              />
              <div className="modal-action">
                <Button className="btn-ghost" onPress={close}>
                  {t("order.back")}
                </Button>
                <Button type="submit" className="btn-error" isPending={remove.isPending}>
                  {t("order.inserts.removeConfirm")}
                </Button>
              </div>
            </Form>
          )}
        </Dialog>
      )}
    </>
  );
}

type AddForm = {
  kind: "kit" | "product";
  kitId: string;
  item: KitItem | null;
  quantity: number;
  /** Dollars, as the field shows it. */
  customsValue: number;
  reason: string;
};

const blank = (): AddForm => ({
  kind: "kit",
  kitId: "",
  item: null,
  quantity: 1,
  customsValue: 1,
  reason: "",
});

const dollars = { style: "currency", currency: "USD" } as const;

/** **Add insert…**: a kit or product at $0, ignoring the rules' caps and conditions. */
export function AddInsertDialog({ order }: { order: { id: string; version: number } }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const refresh = useRefreshOrder();
  const [form, setForm] = useState(blank);
  const edit = (patch: Partial<AddForm>) => setForm((f) => ({ ...f, ...patch }));
  const kits = useQuery(orpc.kits.list.queryOptions({ input: { includeArchived: false } }));

  const add = useMutation({
    mutationFn: (input: AddInsertInput) => client.orders.addInsert(input),
    onSuccess: () => toast.success(t("order.inserts.added")),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: refresh,
  });
  const what = (): AddInsertInput["what"] | null =>
    form.kind === "kit"
      ? form.kitId
        ? { kind: "kit", kitId: form.kitId }
        : null
      : form.item
        ? { kind: "product", productId: form.item.productId, variationId: form.item.variationId }
        : null;

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(blank());
        add.reset();
      }}
    >
      <Button className="btn-outline btn-lg">{t("order.inserts.add")}</Button>
      <Dialog title={t("order.inserts.addTitle")}>
        {(close) => (
          <Form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const chosen = what();
              if (!chosen) return;
              add
                .mutateAsync({
                  id: order.id,
                  expectedVersion: order.version,
                  what: chosen,
                  quantity: form.quantity,
                  customsValueCents: Math.round(form.customsValue * 100),
                  reason: form.reason.trim(),
                })
                .then(close, () => {});
            }}
          >
            <p className="text-sm">{t("order.inserts.addHint")}</p>
            <RadioGroup
              label={t("inserts.whatKind")}
              value={form.kind}
              onChange={(kind) => edit({ kind: kind as AddForm["kind"] })}
            >
              <Radio value="kit">{t("inserts.kinds.kit")}</Radio>
              <Radio value="product">{t("inserts.kinds.product")}</Radio>
            </RadioGroup>
            {form.kind === "kit" ? (
              kits.data?.length === 0 ? (
                <p className="text-sm text-base-content/70">{t("inserts.noKits")}</p>
              ) : (
                <SelectField
                  label={t("inserts.kit")}
                  name="what"
                  isRequired
                  options={(kits.data ?? []).map((kit) => ({ id: kit.id, label: kit.name }))}
                  selectedKey={form.kitId || null}
                  onSelectionChange={(key) => edit({ kitId: String(key) })}
                />
              )
            ) : form.item ? (
              <div className="flex items-center gap-2">
                <span className="grow">
                  <ItemLabel item={form.item} />
                </span>
                <Button className="btn-ghost btn-sm" onPress={() => edit({ item: null })}>
                  {t("inserts.changeProduct")}
                </Button>
              </div>
            ) : (
              <ItemSearch
                label={t("inserts.findProduct")}
                actionLabel={(name) => t("inserts.useProduct", { name })}
                exclude={() => false}
                onPick={(item) => edit({ item })}
              />
            )}
            <div className="flex flex-wrap gap-4">
              <div className="w-40">
                <NumberField
                  label={t("inserts.quantity")}
                  name="quantity"
                  isRequired
                  minValue={1}
                  maxValue={20}
                  step={1}
                  value={form.quantity}
                  onChange={(quantity) => edit({ quantity })}
                />
              </div>
              <div className="w-56">
                <NumberField
                  label={t("inserts.customsValue")}
                  description={t("inserts.customsValueHint")}
                  name="customsValueCents"
                  isRequired
                  minValue={0}
                  maxValue={100}
                  formatOptions={dollars}
                  value={form.customsValue}
                  onChange={(customsValue) => edit({ customsValue })}
                />
              </div>
            </div>
            <TextField
              label={t("order.reason")}
              name="reason"
              isRequired
              maxLength={500}
              validate={(value) => (value.trim() ? null : t("errors.field.required"))}
              value={form.reason}
              onChange={(reason) => edit({ reason })}
            />
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("order.back")}
              </Button>
              <Button
                type="submit"
                className="btn-primary"
                isPending={add.isPending}
                isDisabled={what() === null}
              >
                {t("order.inserts.addConfirm")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
