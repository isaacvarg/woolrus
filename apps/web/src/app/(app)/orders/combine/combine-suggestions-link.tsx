"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { orpc } from "@/lib/orpc";

/** All Orders' link to Combine suggestions, with how many there are (Admin only). */
export function CombineSuggestionsLink() {
  const t = useTranslations();
  // The whole suggestions query, just for a count: a minute old is fine, and a combine or split
  // invalidates it anyway.
  const suggestions = useQuery({
    ...orpc.combine.suggestions.queryOptions(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const count = suggestions.data?.length ?? 0;
  return (
    <Link
      href="/orders/combine"
      className="btn btn-outline gap-2"
      data-testid="combine-suggestions-link"
    >
      {t("combined.suggestions.link")}
      {count > 0 && (
        <>
          <span className="badge badge-secondary tabular-nums" aria-hidden="true">
            {count}
          </span>
          <span className="sr-only">{t("combined.suggestions.count", { count })}</span>
        </>
      )}
    </Link>
  );
}
