"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FREIGHT_NOTE_PLACEHOLDERS,
  type FreightCarrier,
  freightTrackingUrl,
  renderFreightNote,
  SAMPLE_FREIGHT_NOTE_CONTEXT,
  unknownPlaceholders,
} from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Switch, TextAreaField, TextField } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage, useFieldErrors } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";

type FormState = { name: string; trackingUrl: string; astProvider: string; noteTemplate: string };

const emptyForm: FormState = { name: "", trackingUrl: "", astProvider: "", noteTemplate: "" };

// The sample order's pickup date, fixed so the preview doesn't change from day to day.
const samplePickupDate = new Date(2026, 10, 30);

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: orpc.freightCarriers.key() });
}

/** Settings → Freight → Carriers (SPEC-freight "Freight carriers"): list, add, edit, archive. */
export function CarriersManager() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const [showArchived, setShowArchived] = useState(false);
  const carriers = useQuery(
    orpc.freightCarriers.list.queryOptions({ input: { includeArchived: showArchived } }),
  );

  return (
    <section className="card bg-base-100 shadow-sm" aria-labelledby="freight-carriers-title">
      <div className="card-body gap-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 id="freight-carriers-title" className="card-title">
            {t("freightSettings.carriers")}
          </h2>
          <CarrierDialog />
        </div>
        <p className="text-sm text-base-content/70">{t("freightSettings.carriersHint")}</p>
        <Switch isSelected={showArchived} onChange={setShowArchived}>
          {t("freightSettings.showArchived")}
        </Switch>
        {carriers.isPending ? (
          <p>{t("common.loading")}</p>
        ) : carriers.error ? (
          <p role="alert" className="text-error">
            {errorMessage(carriers.error)}
          </p>
        ) : carriers.data.length === 0 ? (
          <p className="text-base-content/70">{t("freightSettings.empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="table" aria-label={t("freightSettings.carriers")}>
              <thead>
                <tr>
                  <th>{t("freightSettings.carrier")}</th>
                  <th>{t("freightSettings.tracking")}</th>
                  <th>{t("freightSettings.template")}</th>
                  <th>
                    <span className="sr-only">{t("freightSettings.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {carriers.data.map((carrier) => (
                  <tr
                    key={carrier.id}
                    className={carrier.archived ? "text-base-content/50" : undefined}
                  >
                    <td className="break-words font-medium">
                      {carrier.name}
                      {carrier.archived && (
                        <span className="badge badge-ghost badge-sm ms-2">
                          {t("freightSettings.archived")}
                        </span>
                      )}
                    </td>
                    <td className="break-all text-sm">
                      {carrier.trackingUrl && <p>{carrier.trackingUrl}</p>}
                      {carrier.astProvider && (
                        <p className="text-base-content/70">AST: {carrier.astProvider}</p>
                      )}
                    </td>
                    <td className="text-sm">
                      {carrier.noteTemplate
                        ? t("freightSettings.hasTemplate")
                        : t("freightSettings.noTemplate")}
                    </td>
                    <td>
                      {!carrier.archived && (
                        <div className="flex justify-end gap-1">
                          <CarrierDialog carrier={carrier} />
                          <ArchiveDialog carrier={carrier} />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

/** Add (no `carrier`) or edit a carrier, with the note template's live preview. */
function CarrierDialog({ carrier }: { carrier?: FreightCarrier }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const fieldErrors = useFieldErrors();
  const invalidate = useInvalidate();
  const initial = (): FormState =>
    carrier
      ? {
          name: carrier.name,
          trackingUrl: carrier.trackingUrl ?? "",
          astProvider: carrier.astProvider ?? "",
          noteTemplate: carrier.noteTemplate ?? "",
        }
      : emptyForm;
  const [form, setForm] = useState(initial);
  // One key per dialog opening: a retried submission can't create two carriers.
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());
  const edit = (patch: Partial<FormState>) => setForm((current) => ({ ...current, ...patch }));
  const [unknown] = unknownPlaceholders(form.noteTemplate);

  const save = useMutation({
    mutationFn: (input: FormState) =>
      carrier
        ? client.freightCarriers.update({ id: carrier.id, ...input })
        : client.freightCarriers.create({ idempotencyKey, ...input }),
    onSuccess: (saved) =>
      toast.success(
        t(carrier ? "freightSettings.updated" : "freightSettings.created", { name: saved.name }),
      ),
    onSettled: invalidate,
  });

  const title = carrier
    ? t("freightSettings.editCarrier", { name: carrier.name })
    : t("freightSettings.add");

  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (!open) return;
        setForm(initial());
        setIdempotencyKey(randomUUID());
        save.reset();
      }}
    >
      {carrier ? (
        <Button className="btn-ghost btn-sm" aria-label={title}>
          {t("freightSettings.edit")}
        </Button>
      ) : (
        <Button>{t("freightSettings.add")}</Button>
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
              label={t("freightSettings.name")}
              name="name"
              isRequired
              maxLength={80}
              value={form.name}
              onChange={(name) => edit({ name })}
              autoFocus
            />
            <TextField
              label={t("freightSettings.trackingUrl")}
              description={t("freightSettings.trackingUrlHint", { token: "{bol}" })}
              name="trackingUrl"
              type="url"
              maxLength={500}
              value={form.trackingUrl}
              onChange={(trackingUrl) => edit({ trackingUrl })}
            />
            <TextField
              label={t("freightSettings.astProvider")}
              description={t("freightSettings.astProviderHint")}
              name="astProvider"
              maxLength={80}
              value={form.astProvider}
              onChange={(astProvider) => edit({ astProvider })}
            />
            <TextAreaField
              label={t("freightSettings.noteTemplate")}
              description={t("freightSettings.noteTemplateHint")}
              name="noteTemplate"
              rows={8}
              maxLength={5000}
              value={form.noteTemplate}
              onChange={(noteTemplate) => edit({ noteTemplate })}
            />
            <PlaceholderList />
            {unknown !== undefined && (
              <p role="alert" className="text-warning">
                {t("errors.freight.unknownPlaceholder", { placeholder: `{${unknown}}` })}
              </p>
            )}
            <NotePreview form={form} />
            {save.error && (
              <p role="alert" className="text-error">
                {errorMessage(save.error)}
              </p>
            )}
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" isPending={save.isPending} isDisabled={unknown !== undefined}>
                {t("common.save")}
              </Button>
            </div>
          </Form>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

function PlaceholderList() {
  const t = useTranslations();
  return (
    <div className="text-sm">
      <p className="font-medium">{t("freightSettings.placeholders")}</p>
      <p className="text-base-content/70">{t("freightSettings.placeholdersHint")}</p>
      <ul className="mt-1 flex flex-wrap gap-1" aria-label={t("freightSettings.placeholders")}>
        {FREIGHT_NOTE_PLACEHOLDERS.map((name) => (
          <li key={name}>
            <code className="badge badge-ghost badge-sm font-mono">{`{${name}}`}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The template rendered against a sample order, as it changes. The carrier and tracking URL come
 * from the form, the store name from the ship-from settings.
 */
function NotePreview({ form }: { form: FormState }) {
  const t = useTranslations();
  const format = useFormatter();
  const settings = useQuery(orpc.settings.get.queryOptions());
  const shipFrom = settings.data?.shipFromAddress;
  const bol = SAMPLE_FREIGHT_NOTE_CONTEXT.bol;
  const trackingUrl = form.trackingUrl.trim();
  const preview = renderFreightNote(form.noteTemplate, {
    ...SAMPLE_FREIGHT_NOTE_CONTEXT,
    carrier: form.name.trim(),
    tracking_url: trackingUrl ? freightTrackingUrl(trackingUrl, bol) : "",
    pickup_date: format.dateTime(samplePickupDate, { dateStyle: "medium" }),
    store_name: shipFrom?.company ?? shipFrom?.name ?? "",
  });

  return (
    <section aria-labelledby="note-preview-title" className="space-y-1">
      <h3 id="note-preview-title" className="font-medium">
        {t("freightSettings.preview")}
      </h3>
      <p className="text-sm text-base-content/70">{t("freightSettings.previewHint")}</p>
      {form.noteTemplate.trim() ? (
        <output
          aria-labelledby="note-preview-title"
          className="block whitespace-pre-wrap break-words rounded-box bg-base-200 p-3 text-sm"
          data-testid="note-preview"
        >
          {preview}
        </output>
      ) : (
        <p className="text-sm text-base-content/70">{t("freightSettings.previewEmpty")}</p>
      )}
    </section>
  );
}

function ArchiveDialog({ carrier }: { carrier: FreightCarrier }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidate();
  const archive = useMutation({
    mutationFn: () => client.freightCarriers.archive({ id: carrier.id }),
    onSuccess: () => toast.success(t("freightSettings.archivedToast", { name: carrier.name })),
    onSettled: invalidate,
  });
  const title = t("freightSettings.archiveCarrier", { name: carrier.name });

  return (
    <DialogTrigger onOpenChange={(open) => open && archive.reset()}>
      <Button className="btn-ghost btn-sm text-error" aria-label={title}>
        {t("freightSettings.archive")}
      </Button>
      <Dialog title={title}>
        {(close) => (
          <>
            <p>{t("freightSettings.archiveBody")}</p>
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
                {t("freightSettings.archive")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}
