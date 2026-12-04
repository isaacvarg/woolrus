// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ActivityEntry,
  type ActivityItem,
  type OrderActivityFeed,
  SummaryStage,
} from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityPanel } from "./activity-panel";

// SPEC-order-activity "UI" and #320: stage groups with counts, collapsed repeats, chips by kind
// with System off, details behind a click, and the generic line for an action with no wording.

const ana = { id: "0199e6a0-0000-7000-8000-00000000000a", name: "Ana" };
const at = (min: number) => new Date(Date.UTC(2026, 10, 17, 10, min));

const item = (id: number, over: Partial<ActivityItem>): ActivityItem => ({
  id: `0199e6a0-0000-7000-8000-${String(id).padStart(12, "0")}`,
  at: at(id),
  category: "status",
  action: "order.claim",
  entityType: "Order",
  actor: ana,
  system: null,
  station: null,
  target: null,
  params: {},
  details: null,
  ...over,
});
const single = (i: ActivityItem): ActivityEntry => ({ ...i, count: 1, firstAt: i.at, members: [] });

const box = (number: number) => ({ kind: "box" as const, number });
const scan = (n: number, number: number) =>
  item(n, {
    category: "packing",
    action: "package.scan",
    entityType: "Package",
    target: box(number),
  });
/** No stage events: the summary renders nothing. */
const noSummary = {
  summary: {
    stages: SummaryStage.options.map((stage) => ({ stage, statusMs: 0, intervals: [] })),
    onHoldMs: 0,
  },
  people: [],
} satisfies Pick<OrderActivityFeed, "summary" | "people">;
const all = { timeline: true, details: true, summary: true, people: true };
const feed: OrderActivityFeed = {
  visible: all,
  ...noSummary,
  truncated: false,
  entries: [
    single(
      item(12, {
        category: "packing",
        // No wording: renders the generic line.
        action: "package.legacyChange",
        entityType: "Package",
        target: box(2),
        details: { before: { weightOz: 36 }, after: { weightOz: 41 } },
      }),
    ),
    // The server groups the two Box 1 scans; the panel joins the Box 2 one to them.
    { ...scan(11, 1), count: 2, firstAt: at(10), members: [scan(11, 1), scan(10, 1)] },
    single(scan(9, 2)),
    single(
      item(8, {
        action: "stage.move",
        station: "Pack 1",
        params: { from: "PICKING", to: "PACKING" },
      }),
    ),
    single(
      item(7, {
        category: "problems",
        action: "void.create",
        entityType: "ItemVoid",
        params: { quantity: 2 },
      }),
    ),
    single(
      item(6, {
        action: "stage.move",
        actor: null,
        system: "store-sync",
        params: { from: "PENDING", to: "PICKING", reason: "Address" },
      }),
    ),
  ],
};

/** What the mocked query answers; a test can swap it and `afterEach` puts `feed` back. */
let shownFeed: OrderActivityFeed = feed;

vi.mock("@/lib/orpc", () => ({
  orpc: {
    orders: {
      activity: {
        queryOptions: ({ input }: { input: { id: string } }) => ({
          queryKey: ["activity", input.id],
          queryFn: async () => shownFeed,
        }),
      },
    },
  },
}));

// The panel reads `?log=` once and writes it with the History API, as the order page's tabs do.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

afterEach(() => {
  cleanup();
  shownFeed = feed;
  window.history.replaceState(null, "", "/");
});

function show() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <QueryClientProvider client={queryClient}>
        <ActivityPanel id="0199e6a0-0000-7000-8000-000000000001" />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return userEvent.setup();
}

const stage = (name: RegExp) => screen.getByRole("button", { name });
const chip = (name: RegExp) =>
  within(screen.getByRole("toolbar", { name: "Show in the log" })).getByRole("button", { name });
const rows = (group: string) =>
  within(
    screen.getAllByTestId("activity-stage").find((s) => s.dataset.stage === group) as HTMLElement,
  ).queryAllByRole("listitem");

describe("ActivityPanel", () => {
  it("groups the log per stage with counts, the current stage open", async () => {
    const user = show();
    const packing = await screen.findByRole("button", { name: /Packing.*current.*5 events/ });
    expect(packing.getAttribute("aria-expanded")).toBe("true");
    // The system move is hidden, so Picking counts only the void.
    const picking = stage(/Picking.*1 event/);
    expect(picking.getAttribute("aria-expanded")).toBe("false");
    expect(rows("PACKING")).toHaveLength(3);
    expect(rows("PICKING")).toHaveLength(0);

    await user.click(picking);
    expect(picking.getAttribute("aria-expanded")).toBe("true");
    expect(rows("PICKING")[0]?.textContent).toContain("Voided 2 units");
    await user.click(packing);
    expect(rows("PACKING")).toHaveLength(0);
  });

  it("collapses repeats into one row that opens in place", async () => {
    const user = show();
    await screen.findAllByTestId("activity-stage");
    const [, run] = rows("PACKING");
    expect(run?.textContent).toContain("Ana");
    expect(run?.textContent).toContain("Scanned 3 items into boxes");
    await user.click(within(run as HTMLElement).getByRole("button", { name: "Show each" }));
    expect(within(run as HTMLElement).getAllByRole("listitem")).toHaveLength(3);
    expect(run?.textContent).toContain("Box 2");
  });

  it("words actions, falls back to the generic line, and keeps details behind a click", async () => {
    const user = show();
    await screen.findAllByTestId("activity-stage");
    const [weight, , move] = rows("PACKING");
    expect(weight?.textContent).toContain("Changed a box");
    expect(weight?.textContent).toContain("Box 2");
    expect(weight?.textContent).not.toContain("36");
    await user.click(within(weight as HTMLElement).getByRole("button", { name: "Details" }));
    within(weight as HTMLElement).getByText("36 → 41");

    expect(move?.textContent).toContain("Moved from Picking to Packing");
    await user.click(within(move as HTMLElement).getByRole("button", { name: "Details" }));
    expect(move?.textContent).toContain("at Pack 1");
  });

  it("hides System until its chip is on, and keeps the choice in the URL", async () => {
    const user = show();
    await screen.findAllByTestId("activity-stage");
    expect(chip(/System\s*1/).getAttribute("aria-pressed")).toBe("false");
    expect(chip(/People\s*5/).getAttribute("aria-pressed")).toBe("true");

    await user.click(chip(/System/));
    await user.click(stage(/Picking.*2 events/));
    expect(rows("PICKING")[1]?.textContent).toContain("Moved from Pending to Picking");
    expect(rows("PICKING")[1]?.textContent).toContain("Store sync");
    expect(rows("PICKING")[1]?.textContent).toContain("Address");
    expect(window.location.search).toBe("?log=people%2Cissues%2Cshipping%2Csystem");

    // A tab switch unmounts the panel; it comes back with System still on.
    cleanup();
    show();
    await screen.findAllByTestId("activity-stage");
    expect(chip(/System/).getAttribute("aria-pressed")).toBe("true");
  });

  it("filters by kind, saying so when nothing is left", async () => {
    const user = show();
    await screen.findAllByTestId("activity-stage");
    await user.click(chip(/People/));
    expect(screen.queryByRole("button", { name: /Packing/ })).toBeNull();
    stage(/Picking.*1 event/);
    await user.click(chip(/Issues/));
    screen.getByText("Nothing to show. Turn on more filters above.");
  });
});

describe("ActivityPanel notes", () => {
  it("links a note entry to the order's Notes tab, without its text", async () => {
    shownFeed = {
      visible: all,
      ...noSummary,
      truncated: false,
      entries: [single(item(5, { category: "notes", action: "create", entityType: "Note" }))],
    };
    show();
    const [note] = await screen.findAllByRole("listitem");
    expect(note?.textContent).toContain("Wrote a note");
    const link = within(note as HTMLElement).getByRole("link", { name: "Open the notes" });
    expect(link.getAttribute("href")).toBe(
      "/orders/0199e6a0-0000-7000-8000-000000000001?tab=notes",
    );
    expect(within(note as HTMLElement).queryByRole("button", { name: "Details" })).toBeNull();
  });
});

describe("ActivityPanel visibility", () => {
  it("shows nothing when the viewer may see no part", async () => {
    shownFeed = {
      visible: { timeline: false, details: false, summary: false, people: false },
      truncated: false,
    };
    show();
    // Loading shows first; once the feed answers, the panel takes itself away.
    await vi.waitFor(() => expect(screen.queryByTestId("activity-panel")).toBeNull());
  });

  it("leaves out the timeline when it is hidden, keeping the people", async () => {
    shownFeed = {
      visible: { ...all, timeline: false, summary: false, details: false },
      truncated: false,
      people: [
        {
          stage: "PICKING",
          people: [{ ...ana, count: 2, firstAt: at(1), lastAt: at(3), spanMs: 2 * 60_000 }],
        },
      ],
    };
    show();
    await screen.findByText(/Ana/);
    expect(screen.queryByRole("toolbar", { name: "Show in the log" })).toBeNull();
    expect(screen.queryByText("Nothing has happened to this order yet.")).toBeNull();
  });
});
