"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import type { OrderLine } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, TextField } from "@/components/ui/fields";
import { Menu, MenuItem } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";

// Per-order correction (SPEC-kits "UI", "Per-order correction"): on a pack line that isn't worked
// yet, an Admin picks another kit or **Ship as sold**, with a reason, or resets it to the kit rules.

/** The radio value for **Ship as sold**; kit ids are UUIDs, so it can't clash. */
const SHIP_AS_SOLD = "ship-as-sold";

export function KitLineMenu({
  orderId,
  orderVersion,
  line,
  onChanged,
}: {
  orderId: string;
  orderVersion: number;
  line: Pick<OrderLine, "id" | "name" | "kit" | "resolution">;
  onChanged: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [editing, setEditing] = useState(false);

  const change = useMutation({
    mutationFn: (input: { kitId: string | null; reason: string }) =>
      client.orders.setLineKit({
        id: orderId,
        lineId: line.id,
        expectedVersion: orderVersion,
        ...input,
      }),
    onSuccess: () => {
      toast.success(t("order.kitCorrection.changed", { name: line.name }));
      setEditing(false);
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: onChanged,
  });
  const reset = useMutation({
    mutationFn: () =>
      client.orders.resetLineKit({ id: orderId, lineId: line.id, expectedVersion: orderVersion }),
    onSuccess: () => toast.success(t("order.kitCorrection.resetDone", { name: line.name })),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: onChanged,
  });

  return (
    <>
      <Menu
        label={t("order.kitCorrection.menu", { name: line.name })}
        trigger="⋯"
        placement="bottom end"
      >
        <MenuItem onAction={() => setEditing(true)}>{t("order.kitCorrection.change")}</MenuItem>
        {line.resolution === "MANUAL" && (
          <MenuItem onAction={() => reset.mutate()}>{t("order.kitCorrection.reset")}</MenuItem>
        )}
      </Menu>
      {editing && (
        <ChangeKitDialog
          line={line}
          isPending={change.isPending}
          onClose={() => setEditing(false)}
          onSubmit={(input) => change.mutate(input)}
        />
      )}
    </>
  );
}

function ChangeKitDialog({
  line,
  isPending,
  onClose,
  onSubmit,
}: {
  line: Pick<OrderLine, "name" | "kit">;
  isPending: boolean;
  onClose: () => void;
  onSubmit: (input: { kitId: string | null; reason: string }) => void;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [choice, setChoice] = useState<string>(line.kit?.id ?? SHIP_AS_SOLD);
  const [reason, setReason] = useState("");
  const kits = useQuery(orpc.kits.list.queryOptions({ input: { includeArchived: false } }));

  return (
    <Dialog
      title={t("order.kitCorrection.title", { name: line.name })}
      isOpen
      onOpenChange={(open) => !open && onClose()}
    >
      {(close) => (
        <Form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit({ kitId: choice === SHIP_AS_SOLD ? null : choice, reason: reason.trim() });
          }}
        >
          <p className="text-sm">{t("order.kitCorrection.hint")}</p>
          <RadioGroup
            label={t("order.kitCorrection.resolveAs")}
            name="kit"
            isRequired
            value={choice}
            onChange={setChoice}
          >
            <Radio value={SHIP_AS_SOLD}>{t("order.kitCorrection.shipAsSold")}</Radio>
            {(kits.data ?? []).map((kit) => (
              <Radio key={kit.id} value={kit.id}>
                {t("order.kitCorrection.kitOption", {
                  name: kit.name,
                  components: kit.components
                    .map((c) => t("kits.componentLine", { quantity: c.quantity, name: c.name }))
                    .join(", "),
                })}
              </Radio>
            ))}
          </RadioGroup>
          {kits.isPending && <p className="text-sm">{t("common.loading")}</p>}
          {kits.error && (
            <p role="alert" className="text-sm text-error">
              {errorMessage(kits.error)}
            </p>
          )}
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
              {t("order.kitCorrection.save")}
            </Button>
          </div>
        </Form>
      )}
    </Dialog>
  );
}
