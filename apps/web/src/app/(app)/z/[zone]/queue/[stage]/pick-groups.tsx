"use client";

import { useQuery } from "@tanstack/react-query";
import { PICK_CANDIDATE_LIMIT, type PickGroupCard, type PickGroupCards } from "@woolrus/contracts";
import { formatWeight } from "@woolrus/core/format";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { BatchCard } from "./batch-card";
import { type BatchOrder, BatchRefusals, useCreateBatch } from "./pick-together";

// Pick groups on the Pending queue (SPEC-picking A2, "UI"): one card per group in the admin's
// order, then the catch-all. The server sorts the orders on every read; live order events refetch
// everything under `pickBatches`, these included. A card only offers, like a suggestion.

/** The catch-all has no id: this key stands in for it in the queue filter. */
export const CATCH_ALL_KEY = "catch-all";

export const groupKey = (card: PickGroupCard) => card.group?.id ?? CATCH_ALL_KEY;

/** The pick groups read for this zone's Pending queue; off while hidden. */
export function usePickGroups(zoneId: string, enabled: boolean) {
  return useQuery({ ...orpc.pickBatches.groups.queryOptions({ input: { zoneId } }), enabled });
}

export function PickGroups({
  data,
  error,
  filterKey,
  onFilter,
  onBeginPicking,
  beginningId,
  onSelect,
  canManageGroups,
}: {
  data: PickGroupCards | undefined;
  /** The read's error, shown in place of the cards. */
  error: unknown;
  /** The card the queue is filtered to, if any. */
  filterKey: string | null;
  /** Tapping a card's body filters the queue to its orders; tapping it again clears it. */
  onFilter: (key: string | null) => void;
  /** A one-order batch begins picking that order the way its queue row does. */
  onBeginPicking: (order: { id: string; version: number }) => void;
  /** The order a Begin Picking is in flight for. */
  beginningId: string | null;
  /** **Select these**: the card's batch replaces the queue's ticks. */
  onSelect: (orders: BatchOrder[]) => void;
  /** Admins get a link to set groups up when there are none. */
  canManageGroups: boolean;
}) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const { create, refused } = useCreateBatch();
  // The card whose **Pick these** is in flight: with several groups on, two cards can share their
  // first order, so the card's own key tells them apart.
  const [creatingKey, setCreatingKey] = useState<string | null>(null);

  const heading = (
    <h2 id="pick-groups" className="text-lg font-semibold">
      {t("queue.groups.title")}
    </h2>
  );
  if (!data) {
    return (
      <section aria-labelledby="pick-groups" className="space-y-2">
        {heading}
        {error ? (
          <div role="alert" className="alert alert-error">
            {errorMessage(error)}
          </div>
        ) : (
          <p className="text-sm text-base-content/70">{t("common.loading")}</p>
        )}
      </section>
    );
  }

  const openBatch = data.openBatch;
  const busy = create.isPending || beginningId !== null;
  const locked = openBatch !== null || busy;
  const catchAllName = data.catchAllName ?? t("pickGroups.catchAllDefault");

  return (
    <section aria-labelledby="pick-groups" className="space-y-2">
      {heading}
      {data.truncated && (
        <p role="status" className="text-sm text-base-content/70">
          {t("queue.groups.truncated", { count: PICK_CANDIDATE_LIMIT })}
        </p>
      )}
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {data.groups.map((card) => {
          const key = groupKey(card);
          const { orders } = card.batch;
          return (
            <li key={key}>
              <GroupCard
                card={card}
                name={card.group?.name ?? catchAllName}
                filtered={filterKey === key}
                onToggleFilter={() => onFilter(filterKey === key ? null : key)}
                openBatch={openBatch}
                actions={
                  orders.length === 1 ? (
                    <Button
                      className="btn-primary flex-1"
                      isDisabled={locked}
                      isPending={beginningId === orders[0]?.id}
                      onPress={() => orders[0] && onBeginPicking(orders[0])}
                    >
                      {t("queue.beginPicking")}
                    </Button>
                  ) : (
                    <>
                      <Button
                        className="btn-outline whitespace-nowrap"
                        isDisabled={locked}
                        onPress={() => onSelect(orders)}
                      >
                        {t("queue.suggestions.selectThese")}
                      </Button>
                      <Button
                        className="btn-primary flex-1 whitespace-nowrap"
                        isDisabled={locked}
                        isPending={create.isPending && creatingKey === key}
                        onPress={() => {
                          setCreatingKey(key);
                          create.mutate(orders);
                        }}
                      >
                        {t("queue.suggestions.pickThese")}
                      </Button>
                    </>
                  )
                }
              />
            </li>
          );
        })}
      </ul>
      {data.groups.length === 1 && canManageGroups && (
        <Link href="/settings/pick-groups" className="link text-sm">
          {t("queue.groups.setUp")}
        </Link>
      )}
      <BatchRefusals refused={refused} />
    </section>
  );
}

function GroupCard({
  card,
  name,
  filtered,
  onToggleFilter,
  openBatch,
  actions,
}: {
  card: PickGroupCard;
  name: string;
  filtered: boolean;
  onToggleFilter: () => void;
  openBatch: { id: string; number: number } | null;
  actions: ReactNode;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const settings = useQuery(orpc.settings.public.queryOptions());
  const weightDisplay = settings.data?.weightDisplay ?? "LB_OZ";
  const { orders, batch } = card;
  const empty = orders.length === 0;

  return (
    // The card body is a tap target for the queue filter; its buttons, links and disclosure keep
    // their own taps. The title is a button for the same filter, the keyboard path to it.
    // biome-ignore lint/a11y/noStaticElementInteractions: the title button is the keyboard path
    // biome-ignore lint/a11y/useKeyWithClickEvents: the title button is the keyboard path
    <div
      className={`h-full rounded-box ${filtered ? "ring-2 ring-primary" : ""} ${empty ? "" : "cursor-pointer"}`}
      data-testid="pick-group-card"
      onClick={(event) => {
        if (empty) return;
        if (!(event.target as HTMLElement).closest("a, button, summary, details")) onToggleFilter();
      }}
    >
      <BatchCard
        label={name}
        title={
          empty ? (
            name
          ) : (
            // The keyboard and screen reader path to the same filter as tapping the card.
            <button
              type="button"
              className="text-start hover:underline"
              aria-pressed={filtered}
              onClick={onToggleFilter}
            >
              {name}
            </button>
          )
        }
        dimmed={empty}
        badge={
          batch.overWeight && (
            <span className="badge badge-warning badge-sm">
              {t("queue.suggestions.overWeight")}
            </span>
          )
        }
        summary={
          // Divs: daisyUI grows a card's paragraphs, which would push the disclosure down.
          <div className="space-y-1 text-sm">
            <div>
              {empty
                ? t("queue.groups.noOrders")
                : t("queue.suggestions.summary", { orders: orders.length, units: card.units })}
            </div>
            {batch.orders.length > 0 && batch.orders.length < orders.length && (
              <div className="text-base-content/70">
                {t("queue.groups.batchTakes", {
                  count: batch.orders.length,
                  weight: formatWeight(batch.weightOz, weightDisplay, locale),
                })}
              </div>
            )}
          </div>
        }
        disclosure={
          empty
            ? undefined
            : {
                label: t("queue.suggestions.orders", { count: orders.length }),
                content: (
                  <ul className="flex flex-wrap gap-1">
                    {orders.map((order) => (
                      <li key={order.id} className="badge badge-ghost">
                        #{order.number}
                      </li>
                    ))}
                  </ul>
                ),
              }
        }
        actions={
          empty ? undefined : (
            <>
              {openBatch && (
                <Link href={`/pick/batch/${openBatch.id}`} className="link w-full text-sm">
                  {t("queue.suggestions.finishFirst", { number: openBatch.number })}
                </Link>
              )}
              {actions}
            </>
          )
        }
      />
    </div>
  );
}
