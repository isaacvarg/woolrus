"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Kit, KitItem, KitSaveImpact } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, NumberField, Switch, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

type Component = KitItem & { quantity: number };
export type FormState = { name: string; source: KitItem | null; components: Component[] };

const emptyForm: FormState = { name: "", source: null, components: [] };
const MAX_COMPONENTS = 20;
const SEARCH_DEBOUNCE_MS = 250;
/** `SearchKitItemsInput`'s limit. */
const SEARCH_MAX = 80;

const sameItem = (a: KitItem, b: KitItem) =>
  a.productId === b.productId && a.variationId === b.variationId;
const itemKey = (item: KitItem) => `${item.productId}:${item.variationId ?? ""}`;

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: orpc.kits.key() });
}

/** A save's toast, followed by what it does to open orders when it does anything. */
export function useImpactMessage() {
  const t = useTranslations();
  return (saved: string, impact: KitSaveImpact) =>
    impact.willUpdate + impact.markedOutOfDate === 0
      ? saved
      : `${saved}. ${t("kits.impact", impact)}`;
}

/** Settings → Kits (SPEC-kits "UI"): active kits, archived ones behind a toggle, and the editor. */
export function KitsManager() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [showArchived, setShowArchived] = useState(false);
  // The previous list stays up while the toggled one loads, so the switch keeps its place and focus.
  const kits = useQuery(
    orpc.kits.list.queryOptions({
      input: { includeArchived: showArchived },
      placeholderData: keepPreviousData,
    }),
  );

  if (kits.isPending) return <p>{t("common.loading")}</p>;
  if (kits.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(kits.error)}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Switch isSelected={showArchived} onChange={setShowArchived}>
          {t("kits.showArchived")}
        </Switch>
        <KitDialog />
      </div>
      {kits.data.length === 0 ? (
        <p className="text-base-content/70">{t("kits.empty")}</p>
      ) : (
        <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
          <table className="table" aria-label={t("kits.title")}>
            <thead>
              <tr>
                <th>{t("kits.kit")}</th>
                <th>{t("kits.source")}</th>
                <th>{t("kits.components")}</th>
                <th>{t("kits.openOrders")}</th>
                <th>
                  <span className="sr-only">{t("kits.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {kits.data.map((kit) => (
                <tr key={kit.id} className={kit.archived ? "text-base-content/50" : undefined}>
                  <td className="break-words font-medium">
                    {kit.name}
                    {kit.archived && (
                      <span className="badge badge-ghost badge-sm ms-2">{t("kits.archived")}</span>
                    )}
                  </td>
                  <td className="break-words">
                    {kit.source ? <ItemLabel item={kit.source} /> : t("kits.noSource")}
                  </td>
                  <td>
                    <ul>
                      {kit.components.map((c) => (
                        <li key={itemKey(c)}>
                          {t("kits.componentLine", { quantity: c.quantity, name: c.name })}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="tabular-nums">{kit.openOrders}</td>
                  <td>
                    <div className="flex justify-end gap-1">
                      {kit.archived ? (
                        <RestoreButton kit={kit} />
                      ) : (
                        <>
                          <KitDialog kit={kit} />
                          <ArchiveDialog kit={kit} />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function ItemLabel({ item }: { item: KitItem }) {
  return (
    <>
      {item.name}
      {item.sku && <span className="text-base-content/70"> · {item.sku}</span>}
    </>
  );
}

/** Products and variations matching `search`, minus `exclude`; each one a button that picks it. */
export function ItemSearch({
  label,
  actionLabel,
  exclude,
  onPick,
}: {
  label: string;
  actionLabel: (name: string) => string;
  exclude: (item: KitItem) => boolean;
  onPick: (item: KitItem) => void;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const items = useQuery({
    ...orpc.kits.items.queryOptions({ input: { search } }),
    enabled: search !== "",
  });
  return (
    <div className="space-y-1">
      <TextField
        label={label}
        type="search"
        maxLength={SEARCH_MAX}
        value={typed}
        onChange={setTyped}
      />
      {items.error && (
        <p role="alert" className="text-sm text-error">
          {errorMessage(items.error)}
        </p>
      )}
      {items.data?.length === 0 && (
        <p className="text-sm text-base-content/70">{t("kits.noItems")}</p>
      )}
      <div className="flex flex-wrap gap-1">
        {items.data
          ?.filter((item) => !exclude(item))
          .map((item) => (
            <Button
              key={itemKey(item)}
              className="btn-outline btn-sm h-auto py-1 text-start"
              aria-label={actionLabel(item.name)}
              onPress={() => {
                onPick(item);
                setTyped("");
                setSearch("");
              }}
            >
              + <ItemLabel item={item} />
            </Button>
          ))}
      </div>
    </div>
  );
}

/**
 * Add (no `kit`) or edit a kit: its name, optional source, and 1–20 components with quantities.
 * `preset` opens the add form filled in, with its own trigger (a pack suggestion, #305).
 */
export function KitDialog({
  kit,
  preset,
}: {
  kit?: Kit;
  preset?: { form: FormState; label: string; ariaLabel: string };
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  const withImpact = useImpactMessage();
  const initial = (): FormState =>
    kit
      ? { name: kit.name, source: kit.source, components: kit.components }
      : (preset?.form ?? emptyForm);
  const [form, setForm] = useState(initial);
  // The revision the form was filled from: a save made since then (a refetch may already show it)
  // must refuse this one, so it's captured on open, not read from props at save time.
  const [revision, setRevision] = useState(kit?.revision);
  // One key per dialog opening: a retried submission can't create two kits.
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());
  const edit = (patch: Partial<FormState>) => setForm((current) => ({ ...current, ...patch }));
  const setComponents = (components: Component[]) => edit({ components });
  const move = (index: number, by: -1 | 1) => {
    const next = [...form.components];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(index + by, 0, moved);
    setComponents(next);
  };

  const save = useMutation({
    mutationFn: (input: FormState) => {
      const fields = {
        name: input.name,
        source: input.source && {
          productId: input.source.productId,
          variationId: input.source.variationId,
        },
        components: input.components.map((c) => ({
          productId: c.productId,
          variationId: c.variationId,
          quantity: c.quantity,
        })),
      };
      return kit
        ? client.kits.update({ ...fields, id: kit.id, expectedRevision: revision ?? kit.revision })
        : client.kits.create({ ...fields, idempotencyKey });
    },
    onSuccess: (saved) =>
      toast.success(
        withImpact(t(kit ? "kits.updated" : "kits.created", { name: saved.name }), saved.impact),
      ),
    onSettled: invalidate,
  });

  const title = kit ? t("kits.editKit", { name: kit.name }) : t("kits.add");

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(initial());
        setRevision(kit?.revision);
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {kit ? (
        <Button className="btn-ghost btn-sm" aria-label={t("kits.editKit", { name: kit.name })}>
          {t("kits.edit")}
        </Button>
      ) : preset ? (
        <Button className="btn-outline btn-sm" aria-label={preset.ariaLabel}>
          {preset.label}
        </Button>
      ) : (
        <Button>{t("kits.add")}</Button>
      )}
      <Dialog title={title}>
        {(close) => (
          <Form
            className="space-y-4"
            validationErrors={fieldErrors(save.error)}
            onSubmit={(event) => {
              event.preventDefault();
              save.mutateAsync(form).then(close, () => {});
            }}
          >
            <TextField
              label={t("kits.name")}
              name="name"
              isRequired
              maxLength={120}
              value={form.name}
              onChange={(name) => edit({ name })}
              autoFocus
            />
            <fieldset className="space-y-1">
              <legend className="fieldset-legend">{t("kits.source")}</legend>
              <p className="text-sm text-base-content/70">{t("kits.sourceHint")}</p>
              {form.source ? (
                <div className="flex items-center gap-2">
                  <span className="grow">
                    <ItemLabel item={form.source} />
                  </span>
                  <Button className="btn-ghost btn-sm" onPress={() => edit({ source: null })}>
                    {t("kits.clearSource")}
                  </Button>
                </div>
              ) : (
                <ItemSearch
                  label={t("kits.findSource")}
                  actionLabel={(name) => t("kits.useAsSource", { name })}
                  exclude={(item) => form.components.some((c) => sameItem(c, item))}
                  onPick={(source) => {
                    edit({ source });
                    // The pack's name is a good default for its kit.
                    if (!form.name.trim()) edit({ name: source.name });
                  }}
                />
              )}
            </fieldset>
            <fieldset className="space-y-1">
              <legend className="fieldset-legend">{t("kits.components")}</legend>
              <p className="text-sm text-base-content/70">{t("kits.componentsHint")}</p>
              {form.components.map((component, index) => (
                <div key={itemKey(component)} className="flex items-end gap-2">
                  <span className="grow pb-3 break-words">
                    <ItemLabel item={component} />
                  </span>
                  <div className="w-24">
                    <NumberField
                      label={t("kits.quantity", { name: component.name })}
                      isRequired
                      minValue={1}
                      maxValue={99}
                      step={1}
                      value={component.quantity}
                      onChange={(quantity) =>
                        setComponents(
                          form.components.map((c, i) => (i === index ? { ...c, quantity } : c)),
                        )
                      }
                    />
                  </div>
                  <Button
                    className="btn-ghost btn-square btn-sm mb-2"
                    aria-label={t("kits.moveUp", { name: component.name })}
                    isDisabled={index === 0}
                    onPress={() => move(index, -1)}
                  >
                    ↑
                  </Button>
                  <Button
                    className="btn-ghost btn-square btn-sm mb-2"
                    aria-label={t("kits.moveDown", { name: component.name })}
                    isDisabled={index === form.components.length - 1}
                    onPress={() => move(index, 1)}
                  >
                    ↓
                  </Button>
                  <Button
                    className="btn-ghost btn-square btn-sm mb-2"
                    aria-label={t("kits.removeComponent", { name: component.name })}
                    onPress={() => setComponents(form.components.filter((_, i) => i !== index))}
                  >
                    ✕
                  </Button>
                </div>
              ))}
              {form.components.length < MAX_COMPONENTS && (
                <ItemSearch
                  label={t("kits.findComponent")}
                  actionLabel={(name) => t("kits.addComponent", { name })}
                  exclude={(item) =>
                    form.components.some((c) => sameItem(c, item)) ||
                    (form.source !== null && sameItem(form.source, item))
                  }
                  onPick={(item) => setComponents([...form.components, { ...item, quantity: 1 }])}
                />
              )}
            </fieldset>
            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button
                type="submit"
                isPending={save.isPending}
                isDisabled={form.components.length === 0}
              >
                {t("common.save")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

function ArchiveDialog({ kit }: { kit: Kit }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const withImpact = useImpactMessage();
  const archive = useMutation({
    mutationFn: () => client.kits.archive({ id: kit.id }),
    onSuccess: ({ impact }) =>
      toast.success(withImpact(t("kits.archivedToast", { name: kit.name }), impact)),
    onSettled: invalidate,
  });

  return (
    <DialogTrigger onOpenChange={(open) => open && archive.reset()}>
      <Button
        className="btn-ghost btn-sm text-error"
        aria-label={t("kits.archiveKit", { name: kit.name })}
      >
        {t("kits.archive")}
      </Button>
      <Dialog title={t("kits.archiveKit", { name: kit.name })}>
        {(close) => (
          <>
            <p>{t("kits.archiveBody")}</p>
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
                {t("kits.archive")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

/** Restoring is refused while another active kit holds the name or source; the toast says which. */
function RestoreButton({ kit }: { kit: Kit }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const withImpact = useImpactMessage();
  const restore = useMutation({
    mutationFn: () => client.kits.restore({ id: kit.id }),
    onSuccess: ({ impact }) =>
      toast.success(withImpact(t("kits.restored", { name: kit.name }), impact)),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });
  return (
    <Button
      className="btn-ghost btn-sm"
      aria-label={t("kits.restoreKit", { name: kit.name })}
      isPending={restore.isPending}
      onPress={() => restore.mutate()}
    >
      {t("kits.restore")}
    </Button>
  );
}
