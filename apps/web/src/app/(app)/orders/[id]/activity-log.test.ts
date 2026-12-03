import type { ActivityEntry, ActivityItem } from "@woolrus/contracts";
import { describe, expect, it } from "vitest";
import {
  activityKind,
  collapseRuns,
  countKinds,
  groupActivity,
  kindsSearch,
  parseKinds,
  sharedTarget,
} from "./activity-log";

const ana = { id: "0199e6a0-0000-7000-8000-00000000000a", name: "Ana" };
const ben = { id: "0199e6a0-0000-7000-8000-00000000000b", name: "Ben" };
const at = (min: number) => new Date(Date.UTC(2026, 10, 17, 10, min));

const item = (id: number, over: Partial<ActivityItem> = {}): ActivityItem => ({
  id: `0199e6a0-0000-7000-8000-${String(id).padStart(12, "0")}`,
  at: at(id),
  category: "picking",
  action: "pick.scan",
  entityType: "OrderItem",
  actor: ana,
  system: null,
  station: null,
  target: { kind: "line", name: `Line ${id}` },
  params: {},
  details: null,
  ...over,
});
const single = (i: ActivityItem): ActivityEntry => ({ ...i, count: 1, firstAt: i.at, members: [] });
const move = (id: number, from: string, to: string, over: Partial<ActivityItem> = {}) =>
  item(id, {
    category: "status",
    action: "stage.move",
    entityType: "Order",
    target: null,
    params: { from, to },
    ...over,
  });
const all = ["people", "issues", "shipping", "system"] as const;

describe("activityKind", () => {
  it("puts problems and shipping first, then system work, then people", () => {
    expect(activityKind({ category: "problems", actor: null })).toBe("issues");
    expect(activityKind({ category: "shipping", actor: ana })).toBe("shipping");
    expect(activityKind({ category: "status", actor: null })).toBe("system");
    expect(activityKind({ category: "packing", actor: ana })).toBe("people");
  });
});

describe("collapseRuns", () => {
  it("joins consecutive items by one person with one action, across targets", () => {
    const runs = collapseRuns([item(5), item(4), item(3, { actor: ben }), item(2), item(1)]);
    expect(runs.map((r) => r.count)).toEqual([2, 1, 2]);
    expect(runs[0]?.head.id).toBe(item(5).id);
    expect(runs[0]?.items.map((i) => i.id)).toEqual([item(5).id, item(4).id]);
  });

  it("keeps a different action, system work and non-work categories apart", () => {
    const runs = collapseRuns([
      item(6),
      item(5, { action: "pick.pickLine" }),
      item(4, { actor: null }),
      item(3, { actor: null }),
      item(2, { category: "notes", action: "create" }),
      item(1, { category: "notes", action: "create" }),
    ]);
    expect(runs.map((r) => r.count)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("keeps a shared target and drops a mixed one", () => {
    const box = { kind: "box", number: 1 } as const;
    const [same] = collapseRuns([item(2, { target: box }), item(1, { target: box })]);
    const [mixed] = collapseRuns([item(2), item(1)]);
    expect(same && sharedTarget(same)).toEqual(box);
    expect(mixed && sharedTarget(mixed)).toBeNull();
  });
});

describe("groupActivity", () => {
  const entries = [
    single(item(9, { category: "packing", action: "package.scan" })),
    single(move(8, "PICKING", "PACKING")),
    // The server's grouped run opens up into its members.
    { ...item(7), count: 2, firstAt: at(6), members: [item(7), item(6)] },
    single(item(5)),
    single(move(4, "PENDING", "PICKING", { actor: null, system: "store-sync" })),
    single(item(3, { category: "store", action: "order.import", actor: null })),
  ];

  it("splits at each stage event, newest first, with counts; the newest is current", () => {
    const groups = groupActivity(entries, all);
    expect(groups.map((g) => [g.stage, g.count, g.current])).toEqual([
      ["PACKING", 2, true],
      ["PICKING", 4, false],
      ["PENDING", 1, false],
    ]);
    expect(groups[1]?.runs.map((r) => r.count)).toEqual([3, 1]);
    expect(groups[1]?.lastAt).toEqual(at(7));
    expect(groups[1]?.firstAt).toEqual(at(4));
  });

  it("filters by kind and drops emptied groups, keeping which one is current", () => {
    const groups = groupActivity(
      [single(move(9, "PACKING", "QA", { actor: null })), ...entries],
      ["people"],
    );
    expect(groups.map((g) => [g.stage, g.count, g.current])).toEqual([
      ["PACKING", 2, false],
      ["PICKING", 3, false],
    ]);
  });

  it("puts a log with no stage events in one group without a stage", () => {
    const groups = groupActivity([single(item(2)), single(item(1))], all);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ stage: null, count: 2, current: true });
  });

  it("counts items per kind", () => {
    expect(countKinds(entries)).toEqual({ people: 5, issues: 0, shipping: 0, system: 2 });
  });
});

describe("?log=", () => {
  it("defaults to everything but System", () => {
    expect(parseKinds(null)).toEqual(["people", "issues", "shipping"]);
    expect(parseKinds("system,issues,bogus")).toEqual(["issues", "system"]);
    expect(parseKinds("")).toEqual([]);
  });

  it("keeps other params and drops the default", () => {
    expect(kindsSearch("?tab=history", ["system", "people"])).toBe(
      "?tab=history&log=people%2Csystem",
    );
    expect(kindsSearch("?tab=history&log=system", ["people", "issues", "shipping"])).toBe(
      "?tab=history",
    );
    expect(kindsSearch("", [])).toBe("?log=");
  });
});
