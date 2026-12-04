"use client";

import { useQuery } from "@tanstack/react-query";
import type { ActivityEntry, ActivityItem } from "@woolrus/contracts";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useFormatter, useNow, useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { useReasonText } from "@/lib/reasons";
import {
  type ActivityKind,
  type ActivityRun,
  type ActivityStageGroup,
  activityKinds,
  countKinds,
  entryRun,
  groupActivity,
  kindsSearch,
  parseKinds,
  sharedTarget,
} from "./activity-log";
import { ActivitySummary } from "./activity-summary";
import { useActivityWording } from "./activity-wording";

/**
 * Everything recorded for the order (SPEC-order-activity "UI"): the order page's History tab and
 * the pack and QA drawers. Under the time-in-stage summary, the log is split per stage (the
 * current one open), repeats collapse into one row, and quick chips filter it by kind, kept in
 * `?log=` so the choice survives tab switches. Refetches on the order's `order_changed` event
 * (`lib/live.ts`).
 */
export function ActivityPanel({ id }: { id: string }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const headingId = useId();
  const searchParams = useSearchParams();
  const [kinds, setKinds] = useState(() => parseKinds(searchParams.get("log")));
  const activity = useQuery(orpc.orders.activity.queryOptions({ input: { id } }));

  const entries = useMemo(() => activity.data?.entries ?? [], [activity.data]);
  const visible = activity.data?.visible;
  const counts = useMemo(() => countKinds(entries), [entries]);
  const groups = useMemo(() => groupActivity(entries, kinds), [entries, kinds]);

  const changeKinds = (next: ActivityKind[]) => {
    setKinds(next);
    // Next keeps useSearchParams in step with the History API; replace, so Back skips filter clicks.
    const search = kindsSearch(window.location.search, next);
    window.history.replaceState(null, "", `${window.location.pathname}${search}`);
  };

  // A viewer whose roles may see no part gets no panel at all (SPEC-order-activity "Visibility").
  if (visible && !Object.values(visible).some(Boolean)) return null;

  return (
    <section aria-labelledby={headingId} className="space-y-3" data-testid="activity-panel">
      <h2 id={headingId} className="text-xl font-bold">
        {t("activity.title")}
      </h2>
      {activity.isPending && <p>{t("common.loading")}</p>}
      {activity.error && <p className="text-error">{errorMessage(activity.error)}</p>}
      {activity.data && (
        <ActivitySummary summary={activity.data.summary} people={activity.data.people} />
      )}
      {visible?.timeline && entries.length === 0 && <p>{t("activity.empty")}</p>}
      {entries.length > 0 && (
        <>
          <ToggleButtonGroup
            aria-label={t("activity.kinds.label")}
            selectionMode="multiple"
            selectedKeys={kinds}
            onSelectionChange={(keys) => changeKinds(activityKinds.filter((k) => keys.has(k)))}
            className="flex flex-wrap gap-2"
          >
            {activityKinds.map((kind) => (
              <ToggleButton
                key={kind}
                id={kind}
                className={({ isSelected }) =>
                  `btn btn-sm h-auto min-h-11 ${isSelected ? "btn-primary" : "btn-outline"}`
                }
              >
                {t(`activity.kinds.${kind}`)}
                <span className="badge badge-sm">{counts[kind]}</span>
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          {groups.length === 0 && <p>{t("activity.filteredEmpty")}</p>}
          <div className="space-y-2">
            {groups.map((group) => (
              <StageGroup key={group.key} group={group} orderId={id} />
            ))}
          </div>
        </>
      )}
      {activity.data?.truncated && (
        <p className="text-sm opacity-70">{t("activity.truncated", { count: entries.length })}</p>
      )}
    </section>
  );
}

/** One stay in a status: a disclosure whose header names the stage and counts its events. */
function StageGroup({ group, orderId }: { group: ActivityStageGroup; orderId: string }) {
  const t = useTranslations();
  const [open, setOpen] = useState(group.current);
  const listId = useId();
  const status = `status.${group.stage}`;
  const label =
    group.stage === null
      ? t("activity.stageNone")
      : t.has(status)
        ? t(status as never)
        : group.stage;

  return (
    <section
      className="rounded-box border-base-300 border"
      data-testid="activity-stage"
      data-stage={group.stage ?? ""}
    >
      <h3>
        <Button
          className="btn-ghost h-auto min-h-11 w-full justify-start gap-2"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onPress={() => setOpen((v) => !v)}
        >
          <span aria-hidden className={`transition-transform ${open ? "rotate-90" : ""}`}>
            ▸
          </span>
          <span className="font-semibold">{label}</span>
          {group.current && (
            <span className="badge badge-primary badge-sm">{t("activity.stageCurrent")}</span>
          )}
          <span className="badge badge-sm ms-auto">
            {t("activity.stageCount", { count: group.count })}
          </span>
        </Button>
      </h3>
      {open && (
        <ol id={listId} className="space-y-2 px-2 pb-2">
          {group.runs.map((run) =>
            run.count === 1 ? (
              <SingleRow key={run.key} item={run.head} orderId={orderId} />
            ) : (
              <RunRow key={run.key} run={run} orderId={orderId} />
            ),
          )}
        </ol>
      )}
    </section>
  );
}

/** One timeline line; the combined order page lists every member's with it. */
export function Entry({ entry, orderId }: { entry: ActivityEntry; orderId: string }) {
  const run = entryRun(entry);
  return run.count === 1 ? (
    <SingleRow item={run.head} orderId={orderId} />
  ) : (
    <RunRow run={run} orderId={orderId} />
  );
}

const rowClass = (problem: boolean) =>
  `rounded-box bg-base-100 p-3 shadow-sm ${problem ? "border-error border-l-4" : ""}`;

function SingleRow({ item, orderId }: { item: ActivityItem; orderId: string }) {
  return (
    <li className={rowClass(item.category === "problems")} data-category={item.category}>
      <ItemBody item={item} orderId={orderId} />
    </li>
  );
}

/** Repeats as one row ("Scanned 12 items") that opens in place to each of them. */
function RunRow({ run, orderId }: { run: ActivityRun; orderId: string }) {
  const t = useTranslations();
  const wording = useActivityWording();
  const [open, setOpen] = useState(false);
  const membersId = useId();
  const problem = run.head.category === "problems";

  return (
    <li className={rowClass(problem)} data-category={run.head.category}>
      <RowLine
        item={run.head}
        text={wording.run(run.head, run.count)}
        target={sharedTarget(run)}
        problem={problem}
      />
      <Button
        className="btn-ghost btn-sm h-auto min-h-11 px-0"
        aria-expanded={open}
        aria-controls={open ? membersId : undefined}
        onPress={() => setOpen((v) => !v)}
      >
        {open ? t("activity.hideMembers") : t("activity.showMembers")}
      </Button>
      {open && (
        <ol id={membersId} className="border-base-300 mt-2 space-y-2 border-l-2 ps-3">
          {run.items.map((member) => (
            <li key={member.id}>
              <ItemBody item={member} orderId={orderId} />
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

/**
 * Initials for who did it. A stand-in for the shared `<Avatar>` (profile pictures, #320's sibling
 * #315): swap this one component when it lands. The name sits next to it, so it's decorative.
 */
function PersonMark({ name }: { name: string }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
  return (
    <span
      aria-hidden
      className="bg-base-300 inline-flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
    >
      {initials}
    </span>
  );
}

/** Person · verb · object · relative time. */
function RowLine({
  item,
  text,
  target,
  problem,
}: {
  item: ActivityItem;
  text: string;
  target: ActivityItem["target"];
  problem: boolean;
}) {
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const wording = useActivityWording();
  const who = wording.who(item) ?? "";

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <PersonMark name={who} />
      <span className="font-semibold">{who}</span>
      <span className={problem ? "text-error font-semibold" : ""}>{text}</span>
      {target && <span className="badge badge-ghost">{wording.target(target)}</span>}
      <time
        dateTime={item.at.toISOString()}
        title={format.dateTime(item.at, { dateStyle: "medium", timeStyle: "short" })}
        className="ms-auto text-sm opacity-70"
      >
        {format.relativeTime(item.at, now)}
      </time>
    </div>
  );
}

function ItemBody({ item, orderId }: { item: ActivityItem; orderId: string }) {
  const t = useTranslations();
  const format = useFormatter();
  const reasonText = useReasonText();
  const wording = useActivityWording();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const reason = typeof item.params.reason === "string" ? item.params.reason : null;
  const hasDetails = item.details !== null || item.station !== null;

  return (
    <div>
      <RowLine
        item={item}
        text={wording.message(item)}
        target={item.target}
        problem={item.category === "problems"}
      />
      {reason && <p className="mt-1 whitespace-pre-line">{reasonText(reason)}</p>}
      {item.category === "notes" && (
        // The feed never carries a note's text; the Notes tab shows it under the note rules.
        <Link
          href={`/orders/${orderId}?tab=notes`}
          className="link inline-flex min-h-11 items-center"
        >
          {t("activity.openNotes")}
        </Link>
      )}
      {hasDetails && (
        <>
          <Button
            className="btn-ghost btn-sm h-auto min-h-11 px-0"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            onPress={() => setOpen((v) => !v)}
          >
            {open ? t("activity.lessDetails") : t("activity.moreDetails")}
          </Button>
          {open && (
            <div id={detailsId} className="mt-1 space-y-1 text-sm">
              <p className="opacity-70">
                {[
                  t("activity.exactTime", {
                    time: format.dateTime(item.at, { dateStyle: "short", timeStyle: "short" }),
                  }),
                  item.station && t("activity.at", { station: item.station }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {item.details && <Changes details={item.details} />}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const show = (value: unknown, none: string) =>
  value === undefined || value === null
    ? none
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Before → after, one line per field that either side has. */
function Changes({ details }: { details: { before: unknown; after: unknown } }) {
  const t = useTranslations();
  const before = fields(details.before);
  const after = fields(details.after);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const none = t("activity.noValue");
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {keys.map((key) => (
        <div key={key} className="contents">
          <dt className="font-mono opacity-70">{key}</dt>
          <dd className="break-words">
            {before[key] === undefined
              ? show(after[key], none)
              : `${show(before[key], none)} → ${show(after[key], none)}`}
          </dd>
        </div>
      ))}
    </dl>
  );
}
