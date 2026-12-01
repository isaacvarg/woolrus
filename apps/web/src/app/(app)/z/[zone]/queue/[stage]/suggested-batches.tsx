"use client";

import { useQuery } from "@tanstack/react-query";
import type { BatchSuggestion } from "@woolrus/contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/fields";
import { orpc } from "@/lib/orpc";
import { BatchCard } from "./batch-card";
import { type BatchOrder, BatchRefusals, useCreateBatch } from "./pick-together";

// Suggested batches on the Pending queue (SPEC-picking A1, "UI"; cards per A2 "Suggestion card
// layout"). The server builds them on every
// read; live order events refetch everything under `pickBatches`, these included. A card only ever
// offers: the picker taps it (A1 decision 4).

export function SuggestedBatches({
  hidden,
  onBeginPicking,
  beginningId,
  onSelect,
  zoneId,
}: {
  /** Suggestions come from this zone's Pending queue. */
  zoneId: string;
  /** While the queue is searched: search finds one order, it doesn't plan a walk. */
  hidden: boolean;
  /** A one-order card begins picking that order the way its queue row does. */
  onBeginPicking: (order: { id: string; version: number }) => void;
  /** The order a Begin Picking is in flight for. */
  beginningId: string | null;
  /** **Select these**: the card's orders replace the queue's ticks, at the versions it was built from. */
  onSelect: (orders: BatchOrder[]) => void;
}) {
  const t = useTranslations();
  const query = useQuery({
    ...orpc.pickBatches.suggestions.queryOptions({ input: { zoneId } }),
    enabled: !hidden,
  });
  const { create, refused } = useCreateBatch();

  const suggestions = query.data?.suggestions ?? [];
  if (hidden || (suggestions.length === 0 && !refused)) return null;
  const openBatch = query.data?.openBatch ?? null;
  // One tap at a time: a create or Begin picking in flight disables every card. The pending card is
  // matched by its first order, since a live refetch replaces the arrays while the create runs.
  const busy = create.isPending || beginningId !== null;
  const locked = openBatch !== null || busy;
  const creating = (orders: BatchOrder[]) =>
    create.isPending && create.variables?.[0]?.id === orders[0]?.id;

  return (
    <section aria-labelledby="suggested-batches" className="space-y-2">
      <h2 id="suggested-batches" className="text-lg font-semibold">
        {t("queue.suggestions.title")}
      </h2>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {suggestions.map((suggestion, index) => (
          <li key={suggestion.orders[0]?.id}>
            <SuggestionCard
              suggestion={suggestion}
              label={t("queue.suggestions.card", { index: index + 1 })}
              openBatch={openBatch}
              actions={
                suggestion.orders.length === 1 ? (
                  <Button
                    className="btn-primary flex-1"
                    isDisabled={locked}
                    isPending={beginningId === suggestion.orders[0]?.id}
                    onPress={() => suggestion.orders[0] && onBeginPicking(suggestion.orders[0])}
                  >
                    {t("queue.beginPicking")}
                  </Button>
                ) : (
                  <>
                    <Button
                      className="btn-outline whitespace-nowrap"
                      isDisabled={locked}
                      onPress={() => onSelect(suggestion.orders)}
                    >
                      {t("queue.suggestions.selectThese")}
                    </Button>
                    <Button
                      className="btn-primary flex-1 whitespace-nowrap"
                      isDisabled={locked}
                      isPending={creating(suggestion.orders)}
                      onPress={() => create.mutate(suggestion.orders)}
                    >
                      {t("queue.suggestions.pickThese")}
                    </Button>
                  </>
                )
              }
            />
          </li>
        ))}
      </ul>
      <BatchRefusals refused={refused} />
    </section>
  );
}

/** How many shared products fit the card's one line; the rest are "+n more". */
const SHARED_ON_CARD = 2;

/** A suggested batch's card: no stats line, the orders and full shared list behind a disclosure. */
export function SuggestionCard({
  suggestion,
  label,
  openBatch,
  actions,
}: {
  suggestion: BatchSuggestion;
  label: string;
  openBatch: { id: string; number: number } | null;
  actions: ReactNode;
}) {
  const t = useTranslations();
  const { orders, shared } = suggestion;
  const onCard = shared.slice(0, SHARED_ON_CARD);
  const more = shared.length - onCard.length;
  return (
    <BatchCard
      label={label}
      title={t("queue.suggestions.summary", { orders: orders.length, units: suggestion.units })}
      badge={
        suggestion.overWeight && (
          <span className="badge badge-warning badge-sm">{t("queue.suggestions.overWeight")}</span>
        )
      }
      summary={
        onCard.length > 0 && (
          // A div: daisyUI grows a card's paragraphs, which would push the disclosure down.
          <div className="flex min-w-0 gap-1 text-sm" data-testid="suggestion-shared">
            <span className="truncate">
              {t("queue.suggestions.shares", {
                products: onCard.map((product) => `${product.name} ×${product.units}`).join(" · "),
              })}
            </span>
            {more > 0 && (
              <span className="shrink-0 text-base-content/70">
                {t("queue.suggestions.more", { count: more })}
              </span>
            )}
          </div>
        )
      }
      disclosure={{
        label: t("queue.suggestions.orders", { count: orders.length }),
        content: (
          <>
            <ul className="flex flex-wrap gap-1">
              {orders.map((order) => (
                <li key={order.id} className="badge badge-ghost">
                  #{order.number}
                </li>
              ))}
            </ul>
            {shared.length > 0 && (
              <ul>
                {shared.map((product) => (
                  <li key={product.key}>
                    {t("queue.suggestions.sharedIn", {
                      name: product.name,
                      units: product.units,
                      orders: product.orders,
                    })}
                  </li>
                ))}
              </ul>
            )}
          </>
        ),
      }}
      actions={
        <>
          {openBatch && (
            <Link href={`/pick/batch/${openBatch.id}`} className="link w-full text-sm">
              {t("queue.suggestions.finishFirst", { number: openBatch.number })}
            </Link>
          )}
          {actions}
        </>
      }
    />
  );
}
