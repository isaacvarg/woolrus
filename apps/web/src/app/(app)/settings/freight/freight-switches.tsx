"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminSettings, FreightNoteMode } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Button, Radio, RadioGroup, Switch } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

// Settings → Freight's three switches (SPEC-freight "Freight settings"), saved through settings.update.

const noteModes: readonly FreightNoteMode[] = ["ASK", "AUTO"];

export function FreightSwitchesSection() {
  const errorMessage = useErrorMessage();
  const settings = useQuery(orpc.settings.get.queryOptions());

  if (settings.isPending) return <span className="loading loading-spinner" />;
  if (settings.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(settings.error)}
      </p>
    );
  }
  return <FreightSwitchesForm settings={settings.data} />;
}

function FreightSwitchesForm({ settings }: { settings: AdminSettings }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const [noteMode, setNoteMode] = useState<FreightNoteMode>(settings.freightNoteMode);
  const [requirePlacards, setRequirePlacards] = useState(settings.freightRequirePlacards);
  const [printTogether, setPrintTogether] = useState(settings.freightPrintTogether);

  const save = useMutation(
    orpc.settings.update.mutationOptions({
      onSuccess: (updated) => {
        queryClient.setQueryData(orpc.settings.get.queryKey(), updated);
        toast.success(t("freightSettings.saved"));
      },
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );

  return (
    <Form
      className="card bg-base-100 shadow-sm"
      aria-labelledby="freight-switches-title"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          freightNoteMode: noteMode,
          freightRequirePlacards: requirePlacards,
          freightPrintTogether: printTogether,
        });
      }}
    >
      <div className="card-body gap-4">
        <h2 id="freight-switches-title" className="card-title">
          {t("freightSettings.switches")}
        </h2>
        <div>
          <RadioGroup
            label={t("freightSettings.noteMode")}
            name="freightNoteMode"
            value={noteMode}
            aria-describedby="freightNoteMode-about"
            onChange={(value) => {
              const mode = noteModes.find((id) => id === value);
              if (mode) setNoteMode(mode);
            }}
          >
            {noteModes.map((mode) => (
              <Radio key={mode} value={mode}>
                {t(`freightSettings.noteMode${mode}`)}
              </Radio>
            ))}
          </RadioGroup>
          <p id="freightNoteMode-about" className="text-sm text-base-content/70">
            {t("freightSettings.noteModeHint")}
          </p>
        </div>
        <div>
          <Switch
            isSelected={requirePlacards}
            onChange={setRequirePlacards}
            aria-describedby="freightRequirePlacards-about"
          >
            {t("freightSettings.requirePlacards")}
          </Switch>
          <p id="freightRequirePlacards-about" className="text-sm text-base-content/70">
            {t("freightSettings.requirePlacardsHint")}
          </p>
        </div>
        <div>
          <Switch
            isSelected={printTogether}
            onChange={setPrintTogether}
            aria-describedby="freightPrintTogether-about"
          >
            {t("freightSettings.printTogether")}
          </Switch>
          <p id="freightPrintTogether-about" className="text-sm text-base-content/70">
            {t("freightSettings.printTogetherHint")}
          </p>
        </div>
        <div className="card-actions justify-end">
          <Button type="submit" isPending={save.isPending}>
            {t("freightSettings.save")}
          </Button>
        </div>
      </div>
    </Form>
  );
}
