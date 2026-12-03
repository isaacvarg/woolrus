"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateSuggestedKitsResult, KitSuggestion } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Checkbox } from "@/components/ui/fields";
import { useErrorMessage, useMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { randomUUID } from "@/lib/uuid";
import { ItemLabel, KitDialog, useImpactMessage } from "./kits-manager";

// Packs without a kit (SPEC-kits "Suggestions", "UI", ticket #305): store packs no kit covers yet,
// each with its suggested component. An Admin creates one at a time in the kit editor, or reviews
// them all and creates the ticked ones at once. Nothing is created without that confirmation.

const packKey = (s: KitSuggestion) => `${s.pack.productId}:${s.pack.variationId ?? ""}`;

type Suggested = KitSuggestion & { component: NonNullable<KitSuggestion["component"]> };
const hasComponent = (s: KitSuggestion): s is Suggested => s.component !== null;

export function PackSuggestions() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const suggestions = useQuery(orpc.kits.suggestions.queryOptions());
  const suggested = suggestions.data?.filter(hasComponent) ?? [];
  // Lifted so the dialog outlives the list: creating the last suggestions empties it, and the
  // result has to stay up until the Admin closes it.
  const [createAllOpen, setCreateAllOpen] = useState(false);

  return (
    <section className="space-y-3" aria-labelledby="packs-without-a-kit">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 id="packs-without-a-kit" className="text-2xl font-bold">
          {t("kitSuggestions.title")}
        </h2>
        {(createAllOpen || suggested.length > 0) && (
          <CreateAllDialog
            suggestions={suggested}
            isOpen={createAllOpen}
            onOpenChange={setCreateAllOpen}
          />
        )}
      </div>
      <p className="text-base-content/70">{t("kitSuggestions.intro")}</p>
      {suggestions.isPending ? (
        <p>{t("common.loading")}</p>
      ) : suggestions.error ? (
        <p role="alert" className="text-error">
          {errorMessage(suggestions.error)}
        </p>
      ) : suggestions.data.length === 0 ? (
        <p className="text-base-content/70">{t("kitSuggestions.empty")}</p>
      ) : (
        <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
          <table className="table" aria-label={t("kitSuggestions.title")}>
            <thead>
              <tr>
                <th>{t("kitSuggestions.pack")}</th>
                <th>{t("kits.openOrders")}</th>
                <th>{t("kitSuggestions.suggestion")}</th>
                <th>
                  <span className="sr-only">{t("kits.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {suggestions.data.map((s) => (
                <tr key={packKey(s)}>
                  <td className="break-words font-medium">
                    <ItemLabel item={s.pack} />
                    <Weight weightOz={s.pack.weightOz} />
                  </td>
                  <td className="tabular-nums">{s.openOrders}</td>
                  <td className="break-words">
                    {s.component ? (
                      <SuggestionLabel suggestion={s as Suggested} />
                    ) : (
                      <span className="text-base-content/70">
                        {t("kitSuggestions.noSuggestion")}
                      </span>
                    )}
                  </td>
                  <td>
                    <div className="flex justify-end">
                      <KitDialog
                        preset={{
                          label: t("kitSuggestions.create"),
                          ariaLabel: t("kitSuggestions.createFor", { name: s.pack.name }),
                          form: {
                            name: s.pack.name,
                            source: s.pack,
                            components: s.component
                              ? [{ ...s.component, quantity: s.quantity }]
                              : [],
                          },
                        }}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Weight({ weightOz }: { weightOz: number | null }) {
  const t = useTranslations();
  if (weightOz === null) return null;
  return (
    <span className="block text-sm font-normal text-base-content/70">
      {t("kitSuggestions.weight", { weight: weightOz })}
    </span>
  );
}

function SuggestionLabel({ suggestion }: { suggestion: Suggested }) {
  const t = useTranslations();
  const { component } = suggestion;
  return (
    <>
      {t("kits.componentLine", { quantity: suggestion.quantity, name: component.name })}
      {component.sku && <span className="text-base-content/70"> · {component.sku}</span>}
      <Weight weightOz={component.weightOz} />
    </>
  );
}

/**
 * The review list: every suggestion ticked; confirming creates the ticked ones in one call. It
 * lists the suggestions as they were when it opened, so a refetch can't change what's reviewed.
 */
function CreateAllDialog({
  suggestions: current,
  isOpen,
  onOpenChange,
}: {
  suggestions: Suggested[];
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const message = useMessage();
  const queryClient = useQueryClient();
  const withImpact = useImpactMessage();
  const [suggestions, setSuggestions] = useState(current);
  const all = (list = suggestions) => new Set(list.map(packKey));
  const [ticked, setTicked] = useState<Set<string>>(all);
  const [idempotencyKey, setIdempotencyKey] = useState(() => randomUUID());
  const [result, setResult] = useState<CreateSuggestedKitsResult | null>(null);

  const create = useMutation({
    mutationFn: (chosen: Suggested[]) =>
      client.kits.createSuggested({
        idempotencyKey,
        entries: chosen.map((s) => ({
          sourceProductId: s.pack.productId,
          sourceVariationId: s.pack.variationId,
          componentProductId: s.component.productId,
          componentVariationId: s.component.variationId,
          quantity: s.quantity,
        })),
      }),
    onSuccess: setResult,
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.kits.key() }),
  });

  const toggle = (key: string, on: boolean) =>
    setTicked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const chosen = suggestions.filter((s) => ticked.has(packKey(s)));

  return (
    <DialogTrigger
      isOpen={isOpen}
      onOpenChange={(open) => {
        onOpenChange(open);
        if (!open) return;
        setSuggestions(current);
        setTicked(all(current));
        setIdempotencyKey(randomUUID());
        setResult(null);
        create.reset();
      }}
    >
      <Button>{t("kitSuggestions.createAll")}</Button>
      <Dialog title={t("kitSuggestions.createAll")}>
        {(close) =>
          result ? (
            <>
              <p role="status" className="font-medium">
                {withImpact(
                  t("kitSuggestions.result", {
                    created: result.created.length,
                    skipped: result.skipped.length,
                  }),
                  result.impact,
                )}
              </p>
              {result.skipped.length > 0 && (
                <ul className="list-disc ps-6">
                  {result.skipped.map(({ entry, name, reason }) => (
                    <li key={`${entry.sourceProductId}:${entry.sourceVariationId ?? ""}`}>
                      {t("kitSuggestions.skippedLine", {
                        name: name ?? entry.sourceProductId,
                        reason: message(reason),
                      })}
                    </li>
                  ))}
                </ul>
              )}
              <div className="modal-action">
                <Button onPress={close}>{t("kitSuggestions.close")}</Button>
              </div>
            </>
          ) : (
            <>
              <p>{t("kitSuggestions.reviewIntro")}</p>
              <div className="flex justify-end">
                {ticked.size > 0 ? (
                  <Button className="btn-ghost btn-sm" onPress={() => setTicked(new Set())}>
                    {t("kitSuggestions.untickAll")}
                  </Button>
                ) : (
                  <Button className="btn-ghost btn-sm" onPress={() => setTicked(all())}>
                    {t("kitSuggestions.tickAll")}
                  </Button>
                )}
              </div>
              <ul className="max-h-96 divide-y divide-base-200 overflow-y-auto">
                {suggestions.map((s) => (
                  <li key={packKey(s)}>
                    <Checkbox
                      aria-label={t("kitSuggestions.include", { name: s.pack.name })}
                      isSelected={ticked.has(packKey(s))}
                      onChange={(on) => toggle(packKey(s), on)}
                    >
                      <span className="grid gap-0.5">
                        <span className="font-medium">
                          <ItemLabel item={s.pack} />
                        </span>
                        <span className="text-sm">
                          {t("kits.componentLine", {
                            quantity: s.quantity,
                            name: s.component.name,
                          })}
                          {s.component.sku && ` · ${s.component.sku}`}
                          {" · "}
                          {t("kitSuggestions.openOrders", { count: s.openOrders })}
                        </span>
                      </span>
                    </Checkbox>
                  </li>
                ))}
              </ul>
              {create.error && (
                <p role="alert" className="text-error">
                  {errorMessage(create.error)}
                </p>
              )}
              <div className="modal-action">
                <Button className="btn-ghost" onPress={close}>
                  {t("common.cancel")}
                </Button>
                <Button
                  isPending={create.isPending}
                  isDisabled={chosen.length === 0}
                  onPress={() => create.mutate(chosen)}
                >
                  {t("kitSuggestions.confirm", { count: chosen.length })}
                </Button>
              </div>
            </>
          )
        }
      </Dialog>
    </DialogTrigger>
  );
}
