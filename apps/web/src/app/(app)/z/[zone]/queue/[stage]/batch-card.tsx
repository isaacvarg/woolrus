import type { ReactNode } from "react";

// One card for a batch the Pending queue offers: a suggested batch (SPEC-picking A2 "Suggestion card
// layout") and, later, a pick group's card. Laid out for a glance on a tablet: a title, a short
// summary, a disclosure closed by default for the detail, and a button row pinned to the bottom so
// buttons line up across cards in the grid.

export function BatchCard({
  label,
  title,
  badge,
  summary,
  disclosure,
  actions,
  dimmed = false,
}: {
  /** The card's accessible name. */
  label: string;
  /** What the picker signs up for, e.g. "8 orders · 40 items", or a group's name. */
  title: ReactNode;
  /** Beside the title: only what changes what the picker can do, like "Over cart weight". */
  badge?: ReactNode;
  /** Lines under the title. */
  summary?: ReactNode;
  /** Closed by default. */
  disclosure?: { label: ReactNode; content: ReactNode };
  /** The button row; nothing renders the row when it's empty. */
  actions?: ReactNode;
  /** An empty group: shown, but not offered. */
  dimmed?: boolean;
}) {
  return (
    <article
      aria-label={label}
      className={`card h-full bg-base-100 shadow-sm ${dimmed ? "opacity-60" : ""}`}
    >
      <div className="card-body gap-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{title}</h3>
          {badge}
        </div>
        {summary}
        {disclosure && (
          <details className="text-sm">
            <summary className="cursor-pointer select-none py-1 text-base-content/80">
              {disclosure.label}
            </summary>
            <div className="space-y-2 pt-1">{disclosure.content}</div>
          </details>
        )}
        {actions && <div className="card-actions mt-auto items-center pt-2">{actions}</div>}
      </div>
    </article>
  );
}
