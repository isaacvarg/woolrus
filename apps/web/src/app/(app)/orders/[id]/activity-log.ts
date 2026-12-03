import type { ActivityEntry, ActivityItem } from "@woolrus/contracts";

// The History tab's log, shaped for scanning (#320): entries split into stage groups, runs of
// repeats collapsed into one row, and quick filters by kind. Pure, so the panel only renders.

/** The quick filter chips. Every item is exactly one kind. */
export const activityKinds = ["people", "issues", "shipping", "system"] as const;
export type ActivityKind = (typeof activityKinds)[number];

/** System work is noise for most readers: off until someone turns it on. */
export const defaultKinds: readonly ActivityKind[] = ["people", "issues", "shipping"];

/** Problems first, then shipping (whoever did it), then system work, then people. */
export function activityKind(item: Pick<ActivityItem, "category" | "actor">): ActivityKind {
  if (item.category === "problems") return "issues";
  if (item.category === "shipping") return "shipping";
  return item.actor ? "people" : "system";
}

/** `?log=` as the panel reads it: a comma list of kinds; absent is the default set. */
export function parseKinds(value: string | null | undefined): ActivityKind[] {
  if (value === null || value === undefined) return [...defaultKinds];
  const wanted = new Set(value.split(","));
  return activityKinds.filter((kind) => wanted.has(kind));
}

/** The query string with `?log=` set to `kinds`, keeping the other params; the default is dropped. */
export function kindsSearch(current: string, kinds: readonly ActivityKind[]): string {
  const params = new URLSearchParams(current);
  const value = activityKinds.filter((kind) => kinds.includes(kind)).join(",");
  if (value === defaultKinds.join(",")) params.delete("log");
  else params.set("log", value);
  const search = params.toString();
  return search ? `?${search}` : "";
}

/**
 * One row: a run of consecutive items by the same person with the same action, newest first.
 * A single item is a run of one. `key` is the newest item's id.
 */
export type ActivityRun = {
  key: string;
  /** Newest first, with the server's grouped entries opened up. */
  items: ActivityItem[];
  /** The newest item: who, what and when for the row. */
  head: ActivityItem;
  count: number;
  kind: ActivityKind;
};

/**
 * One stay in a status, newest first. `stage` is null for activity before any stage event. `key`
 * is the id of the stage event that opened it, so it stays put as new activity arrives.
 */
export type ActivityStageGroup = {
  key: string;
  stage: string | null;
  /** The order's current stay: the newest segment of the whole log. */
  current: boolean;
  runs: ActivityRun[];
  /** Items in the runs (a run counts each of its items). */
  count: number;
  /** The group's newest and oldest item times. */
  lastAt: Date;
  firstAt: Date;
};

/** Categories whose repeats collapse; status changes, problems, shipping and notes stay one per row. */
const collapsing = new Set<ActivityItem["category"]>(["picking", "packing", "qa"]);

const isStageEvent = (item: ActivityItem) =>
  item.action === "stage.move" || item.action === "stage.import";

const itemsOf = (entry: ActivityEntry): ActivityItem[] =>
  entry.members.length > 0 ? entry.members : [stripEntry(entry)];

function stripEntry({ count: _c, firstAt: _f, members: _m, ...item }: ActivityEntry): ActivityItem {
  return item;
}

const joins = (run: ActivityRun, item: ActivityItem) =>
  collapsing.has(item.category) &&
  item.actor !== null &&
  item.actor.id === run.head.actor?.id &&
  item.action === run.head.action &&
  item.entityType === run.head.entityType;

/** One server entry as a row, for lists that don't collapse further (the combined order page). */
export function entryRun(entry: ActivityEntry): ActivityRun {
  const items = itemsOf(entry);
  const head = items[0] ?? stripEntry(entry);
  return { key: entry.id, items, head, count: items.length, kind: activityKind(head) };
}

/** Collapses consecutive items (newest first) by the same person with the same action. */
export function collapseRuns(items: readonly ActivityItem[]): ActivityRun[] {
  const runs: ActivityRun[] = [];
  for (const item of items) {
    const last = runs.at(-1);
    if (last && joins(last, item)) {
      last.items.push(item);
      last.count += 1;
    } else {
      runs.push({ key: item.id, items: [item], head: item, count: 1, kind: activityKind(item) });
    }
  }
  return runs;
}

/**
 * Splits the log (newest first) at each stage event: a group holds the event that entered a
 * status and everything after it until the next one. Activity before the first stage event goes
 * in the status that event left, or a `null` stage when there is none. Only items whose kind is
 * in `kinds` are kept; groups left empty are dropped.
 */
export function groupActivity(
  entries: readonly ActivityEntry[],
  kinds: readonly ActivityKind[],
): ActivityStageGroup[] {
  const shown = new Set(kinds);
  const segments: { key: string; stage: string | null; items: ActivityItem[] }[] = [];
  let pending: ActivityItem[] = [];
  let oldestFrom: string | null = null;

  for (const item of entries.flatMap(itemsOf)) {
    pending.push(item);
    if (!isStageEvent(item)) continue;
    const to = typeof item.params.to === "string" ? item.params.to : null;
    segments.push({ key: item.id, stage: to, items: pending });
    pending = [];
    oldestFrom = typeof item.params.from === "string" ? item.params.from : null;
  }
  if (pending.length > 0) segments.push({ key: "before", stage: oldestFrom, items: pending });

  return segments.flatMap((segment, index) => {
    const items = segment.items.filter((item) => shown.has(activityKind(item)));
    const first = items[0];
    const last = items.at(-1);
    if (!first || !last) return [];
    return [
      {
        key: segment.key,
        stage: segment.stage,
        current: index === 0,
        runs: collapseRuns(items),
        count: items.length,
        lastAt: first.at,
        firstAt: last.at,
      },
    ];
  });
}

/** How many items of each kind the log has, for the chips. */
export function countKinds(entries: readonly ActivityEntry[]): Record<ActivityKind, number> {
  const counts: Record<ActivityKind, number> = { people: 0, issues: 0, shipping: 0, system: 0 };
  for (const item of entries.flatMap(itemsOf)) counts[activityKind(item)] += 1;
  return counts;
}

/** The run's target, when every item shares it (else the row leaves it out). */
export function sharedTarget(run: ActivityRun): ActivityItem["target"] {
  const target = run.head.target;
  const key = JSON.stringify(target);
  return run.items.every((item) => JSON.stringify(item.target) === key) ? target : null;
}
