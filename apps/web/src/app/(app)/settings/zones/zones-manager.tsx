"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isAllowedFlow, type ShippingMode, type StageOrder, type Zone } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, Switch, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

const stageOrders: StageOrder[] = ["PICK_PACK_QA", "PICK_QA_PACK"];
const shippingModes: ShippingMode[] = ["CARRIER_LABELS", "FREIGHT"];

type FormState = { name: string; stageOrder: StageOrder; shippingMode: ShippingMode };

const emptyForm: FormState = { name: "", stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" };

/** Zones show on orders and All Orders, so order queries refetch along with the list. */
function useInvalidate() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.zones.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
    ]);
}

/** Settings → Zones (SPEC-zones): list in position order, add, edit, archive and reorder. */
export function ZonesManager() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const [showArchived, setShowArchived] = useState(false);
  const zones = useQuery(
    orpc.zones.list.queryOptions({ input: { includeArchived: showArchived } }),
  );

  // A list changed by another admin since it loaded is refused (conflict); the refetch shows it.
  const reorder = useMutation({
    mutationFn: (ids: string[]) => client.zones.reorder({ ids }),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });
  const active = (zones.data ?? []).filter((zone) => !zone.archived);
  const move = (index: number, by: -1 | 1) => {
    const ids = active.map((zone) => zone.id);
    const [id] = ids.splice(index, 1);
    if (id === undefined) return;
    ids.splice(index + by, 0, id);
    reorder.mutate(ids);
  };

  if (zones.isPending) return <p>{t("common.loading")}</p>;
  if (zones.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(zones.error)}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Switch isSelected={showArchived} onChange={setShowArchived}>
          {t("zones.showArchived")}
        </Switch>
        <ZoneDialog />
      </div>
      <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
        <table className="table" aria-label={t("zones.title")}>
          <thead>
            <tr>
              <th>{t("zones.zone")}</th>
              <th>{t("zones.flow")}</th>
              <th>{t("zones.openOrders")}</th>
              <th>
                <span className="sr-only">{t("zones.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {zones.data.map((zone) => {
              const index = active.findIndex((z) => z.id === zone.id);
              return (
                <tr key={zone.id} className={zone.archived ? "text-base-content/50" : undefined}>
                  <td className="break-words">
                    <p className="font-medium">
                      {zone.name}
                      {zone.isDefault && (
                        <span className="badge badge-ghost badge-sm ms-2">
                          {t("zones.default")}
                        </span>
                      )}
                      {zone.archived && (
                        <span className="badge badge-ghost badge-sm ms-2">
                          {t("zones.archived")}
                        </span>
                      )}
                    </p>
                  </td>
                  <td>
                    <p>{t(`zones.stageOrder.${zone.stageOrder}`)}</p>
                    <p className="text-sm text-base-content/70">
                      {t(`zones.shippingMode.${zone.shippingMode}`)}
                    </p>
                  </td>
                  <td className="tabular-nums">{zone.openOrders}</td>
                  <td>
                    {!zone.archived && (
                      <div className="flex justify-end gap-1">
                        <Button
                          className="btn-ghost btn-square"
                          aria-label={t("zones.moveUp", { name: zone.name })}
                          isDisabled={index === 0 || reorder.isPending}
                          onPress={() => move(index, -1)}
                        >
                          ↑
                        </Button>
                        <Button
                          className="btn-ghost btn-square"
                          aria-label={t("zones.moveDown", { name: zone.name })}
                          isDisabled={index === active.length - 1 || reorder.isPending}
                          onPress={() => move(index, 1)}
                        >
                          ↓
                        </Button>
                        <ZoneDialog zone={zone} />
                        {!zone.isDefault && <ArchiveDialog zone={zone} />}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Add (no `zone`) or edit a zone. The flow is locked for the default zone and while the zone has
 * open orders; the server refuses both too.
 */
function ZoneDialog({ zone }: { zone?: Zone }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  const initial = (): FormState =>
    zone
      ? { name: zone.name, stageOrder: zone.stageOrder, shippingMode: zone.shippingMode }
      : emptyForm;
  const [form, setForm] = useState(initial);
  // One key per dialog opening: a retried submission can't create two zones.
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());
  const edit = (patch: Partial<FormState>) => setForm((current) => ({ ...current, ...patch }));
  const flowLocked = zone !== undefined && (zone.isDefault || zone.openOrders > 0);
  const allowed = isAllowedFlow(form);

  const save = useMutation({
    mutationFn: (input: FormState) =>
      zone
        ? client.zones.update({
            id: zone.id,
            name: input.name,
            ...(!flowLocked && { stageOrder: input.stageOrder, shippingMode: input.shippingMode }),
          })
        : client.zones.create({ idempotencyKey, ...input }),
    onSuccess: (saved) =>
      toast.success(t(zone ? "zones.updated" : "zones.created", { name: saved.name })),
    onSettled: invalidate,
  });

  const title = zone ? t("zones.editZone", { name: zone.name }) : t("zones.add");

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(initial());
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {zone ? (
        <Button className="btn-ghost btn-sm" aria-label={t("zones.editZone", { name: zone.name })}>
          {t("zones.edit")}
        </Button>
      ) : (
        <Button>{t("zones.add")}</Button>
      )}
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-2"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutateAsync(form).then(close, () => {});
            }}
          >
            <TextField
              label={t("zones.name")}
              name="name"
              isRequired
              maxLength={60}
              value={form.name}
              onChange={(name) => edit({ name })}
              autoFocus
            />
            {flowLocked && (
              <p className="text-sm text-base-content/70">
                {zone?.isDefault
                  ? t("zones.defaultFlowLocked")
                  : t("zones.flowLocked", { count: zone?.openOrders ?? 0 })}
              </p>
            )}
            <RadioGroup
              label={t("zones.stageOrderLabel")}
              name="stageOrder"
              value={form.stageOrder}
              isDisabled={flowLocked}
              onChange={(value) => edit({ stageOrder: value as StageOrder })}
            >
              {stageOrders.map((value) => (
                <Radio key={value} value={value}>
                  {t(`zones.stageOrder.${value}`)}
                </Radio>
              ))}
            </RadioGroup>
            <RadioGroup
              label={t("zones.shippingModeLabel")}
              name="shippingMode"
              value={form.shippingMode}
              isDisabled={flowLocked}
              onChange={(value) => edit({ shippingMode: value as ShippingMode })}
            >
              {shippingModes.map((value) => (
                <Radio key={value} value={value}>
                  {t(`zones.shippingMode.${value}`)}
                </Radio>
              ))}
            </RadioGroup>
            {!allowed && (
              <p role="alert" className="text-warning">
                {t("errors.zones.labelsNeedPackBeforeQa")}
              </p>
            )}
            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" isPending={save.isPending} isDisabled={!allowed}>
                {t("common.save")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

function ArchiveDialog({ zone }: { zone: Zone }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const archive = useMutation({
    mutationFn: () => client.zones.archive({ id: zone.id }),
    onSuccess: () => toast.success(t("zones.archivedToast", { name: zone.name })),
    onSettled: invalidate,
  });

  return (
    <DialogTrigger onOpenChange={(open) => open && archive.reset()}>
      <Button
        className="btn-ghost btn-sm text-error"
        aria-label={t("zones.archiveZone", { name: zone.name })}
      >
        {t("zones.archive")}
      </Button>
      <Dialog title={t("zones.archiveZone", { name: zone.name })}>
        {(close) => (
          <>
            <p>{t("zones.archiveBody")}</p>
            {archive.error && (
              <p role="alert" className="text-error">
                {errorMessage(archive.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button
                className="btn-error"
                isPending={archive.isPending}
                onPress={() => archive.mutateAsync().then(close, () => {})}
              >
                {t("zones.archive")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
