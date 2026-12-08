"use client";

import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import type { InsertRule } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  Button as AriaButton,
  DropIndicator,
  GridList,
  GridListItem,
  type Key,
  useDragAndDrop,
} from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Switch } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { RuleDialog } from "./rule-editor";
import { useImpactMessage, useInvalidateInserts, useRuleSummary } from "./rule-summary";

/** `ids` with `moved` taken out and put before or after `target`. */
export function reordered(
  ids: readonly string[],
  moved: ReadonlySet<Key>,
  target: Key,
  dropPosition: "before" | "after" | "on",
): string[] {
  const rest = ids.filter((id) => !moved.has(id));
  const at = rest.indexOf(String(target));
  if (at === -1) return [...ids];
  const insertAt = dropPosition === "after" ? at + 1 : at;
  const movedIds = ids.filter((id) => moved.has(id));
  return [...rest.slice(0, insertAt), ...movedIds, ...rest.slice(insertAt)];
}

/**
 * Settings → Inserts (SPEC-inserts "UI"): active rules in evaluation order, dragged to reorder;
 * archived ones behind a toggle; the grouped editor.
 */
export function InsertsManager() {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidateInserts();
  const [showArchived, setShowArchived] = useState(false);
  // The previous list stays up while the toggled one loads, so the switch keeps its place and focus.
  const rules = useQuery(
    orpc.inserts.list.queryOptions({
      input: { includeArchived: showArchived },
      placeholderData: keepPreviousData,
    }),
  );
  const active = (rules.data ?? []).filter((rule) => !rule.archived);
  const archived = (rules.data ?? []).filter((rule) => rule.archived);
  // Shown in the dragged order at once; a refusal (another Admin changed the list) refetches theirs.
  const [pending, setPending] = useState<string[] | null>(null);
  const reorder = useMutation({
    mutationFn: (ids: string[]) => client.inserts.reorder({ ids }),
    onSuccess: () => toast.success(t("inserts.reordered")),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: async () => {
      await invalidate();
      setPending(null);
    },
  });
  const ordered = pending
    ? pending.flatMap((id) => active.filter((rule) => rule.id === id))
    : active;

  const { dragAndDropHooks } = useDragAndDrop({
    getItems: (keys) =>
      [...keys].map((key) => ({
        "text/plain": active.find((rule) => rule.id === key)?.name ?? String(key),
      })),
    isDisabled: reorder.isPending,
    // Between rules only: a rule is never dropped onto another.
    renderDropIndicator: (target) => (
      <DropIndicator
        target={target}
        className="outline-1 outline-primary data-drop-target:outline-2"
      />
    ),
    onReorder: (event) => {
      const ids = reordered(
        ordered.map((rule) => rule.id),
        event.keys,
        event.target.key,
        event.target.dropPosition,
      );
      setPending(ids);
      reorder.mutate(ids);
    },
  });

  if (rules.isPending) return <p>{t("common.loading")}</p>;
  if (rules.error) {
    return (
      <p role="alert" className="text-error">
        {errorMessage(rules.error)}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Switch isSelected={showArchived} onChange={setShowArchived}>
          {t("inserts.showArchived")}
        </Switch>
        <RuleDialog />
      </div>
      {active.length === 0 ? (
        <p className="text-base-content/70">{t("inserts.empty")}</p>
      ) : (
        <>
          <p className="text-sm text-base-content/70">{t("inserts.dragHint")}</p>
          <GridList
            aria-label={t("inserts.rules")}
            items={ordered}
            dragAndDropHooks={dragAndDropHooks}
            className="divide-y divide-base-300 rounded-box bg-base-100 shadow-sm"
          >
            {(rule) => (
              <GridListItem
                id={rule.id}
                textValue={rule.name}
                className="flex items-start gap-2 p-3 outline-none data-dragging:opacity-50 data-drop-target:bg-base-200 data-focus-visible:outline-2 data-focus-visible:outline-primary"
              >
                <AriaButton
                  slot="drag"
                  aria-label={t("inserts.dragRule", { name: rule.name })}
                  className="btn btn-ghost btn-square btn-sm cursor-grab"
                >
                  ⠿
                </AriaButton>
                <span className="w-6 pt-1 tabular-nums text-base-content/70">
                  {t("inserts.position", { n: ordered.indexOf(rule) + 1 })}
                </span>
                <RuleDetails rule={rule} />
                <div className="flex shrink-0 gap-1">
                  <RuleDialog rule={rule} />
                  <ArchiveDialog rule={rule} />
                </div>
              </GridListItem>
            )}
          </GridList>
        </>
      )}
      {showArchived && archived.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xl font-semibold">{t("inserts.archivedTitle")}</h2>
          <ul
            aria-label={t("inserts.archivedTitle")}
            className="divide-y divide-base-300 rounded-box bg-base-100 shadow-sm"
          >
            {archived.map((rule) => (
              <li key={rule.id} className="flex items-start gap-2 p-3 text-base-content/60">
                <RuleDetails rule={rule} />
                <RestoreButton rule={rule} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function RuleDetails({ rule }: { rule: InsertRule }) {
  const t = useTranslations();
  const summary = useRuleSummary();
  return (
    <div className="min-w-0 grow space-y-0.5 break-words">
      <p className="font-medium">
        {rule.name}
        {!rule.enabled && !rule.archived && (
          <span className="badge badge-ghost badge-sm ms-2">{t("inserts.disabled")}</span>
        )}
        {rule.archived && (
          <span className="badge badge-ghost badge-sm ms-2">{t("inserts.archived")}</span>
        )}
        {rule.exclusive && (
          <span className="badge badge-outline badge-sm ms-2">
            {t("inserts.summary.exclusive")}
          </span>
        )}
      </p>
      <p>{summary.what(rule)}</p>
      <p className="text-sm text-base-content/70">{summary.which(rule)}</p>
      <p className="text-sm text-base-content/70">
        {summary.window(rule)} · {summary.chance(rule)} · {summary.caps(rule)}
      </p>
      <p className="text-sm text-base-content/70">
        {t("inserts.added", { recent: rule.added7d, total: rule.addedTotal })}
      </p>
    </div>
  );
}

function ArchiveDialog({ rule }: { rule: InsertRule }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidateInserts();
  const archive = useMutation({
    mutationFn: () => client.inserts.archive({ id: rule.id }),
    onSuccess: () => toast.success(t("inserts.archivedToast", { name: rule.name })),
    onSettled: invalidate,
  });

  return (
    <DialogTrigger onOpenChange={(open) => open && archive.reset()}>
      <Button
        className="btn-ghost btn-sm text-error"
        aria-label={t("inserts.archiveRule", { name: rule.name })}
      >
        {t("inserts.archive")}
      </Button>
      <Dialog title={t("inserts.archiveRule", { name: rule.name })}>
        {(close) => (
          <>
            <p>{t("inserts.archiveBody")}</p>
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
                {t("inserts.archive")}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </DialogTrigger>
  );
}

/** Refused while another active rule has the name; the toast says so. */
function RestoreButton({ rule }: { rule: InsertRule }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const invalidate = useInvalidateInserts();
  const withImpact = useImpactMessage();
  const restore = useMutation({
    mutationFn: () => client.inserts.restore({ id: rule.id }),
    onSuccess: ({ impact }) =>
      toast.success(withImpact(t("inserts.restored", { name: rule.name }), impact)),
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: invalidate,
  });
  return (
    <Button
      className="btn-ghost btn-sm"
      aria-label={t("inserts.restoreRule", { name: rule.name })}
      isPending={restore.isPending}
      onPress={() => restore.mutate()}
    >
      {t("inserts.restore")}
    </Button>
  );
}
