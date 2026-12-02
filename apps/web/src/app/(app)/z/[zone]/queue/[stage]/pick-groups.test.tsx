// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PickGroupCard, PickGroupCards } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATCH_ALL_KEY, PickGroups } from "./pick-groups";

// SPEC-picking A2 "UI", criteria 26–28: one card per group then the catch-all; empty groups are
// dimmed with nothing to press; a card's body and its title button filter the queue; the cards
// only offer (Select these, Pick these, Begin picking), locked while a batch is open.

// A create that never settles keeps **Pick these** pending for the spinner test.
const create = vi.fn((_input: unknown) => new Promise(() => {}));

vi.mock("@/lib/orpc", () => ({
  orpc: {
    settings: {
      public: {
        queryOptions: () => ({
          queryKey: ["settings", "public"],
          queryFn: async () => ({ weightDisplay: "LB_OZ" }),
        }),
      },
    },
  },
  client: { pickBatches: { create: (input: unknown) => create(input) } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(() => {
  cleanup();
  create.mockClear();
});

const ref = (id: string) => ({ id, number: id.toUpperCase(), version: 1 });

function groupCard(
  group: PickGroupCard["group"],
  ids: string[],
  batchIds: string[] = ids,
): PickGroupCard {
  return {
    group,
    orders: ids.map(ref),
    units: ids.length * 2,
    weightOz: 10,
    missingWeightCount: 0,
    oldest: ids.length ? { number: ids[0]?.toUpperCase() ?? "", orderedAt: new Date(0) } : null,
    batch: { orders: batchIds.map(ref), weightOz: 10, overWeight: false },
  };
}

const samples = { id: "00000000-0000-4000-8000-000000000001", name: "Samples" };
const oils = { id: "00000000-0000-4000-8000-000000000002", name: "Oils" };

const cards = (overrides: Partial<PickGroupCards> = {}): PickGroupCards => ({
  groups: [groupCard(samples, ["a", "b"]), groupCard(oils, []), groupCard(null, ["c", "d"])],
  catchAllName: null,
  openBatch: null,
  truncated: false,
  ...overrides,
});

function show(props: Partial<Parameters<typeof PickGroups>[0]> = {}, locale: "en" | "es" = "en") {
  const handlers = {
    onFilter: vi.fn(),
    onBeginPicking: vi.fn(),
    onSelect: vi.fn(),
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <QueryClientProvider client={queryClient}>
        <PickGroups
          data={cards()}
          error={null}
          filterKey={null}
          beginningId={null}
          canManageGroups={false}
          {...handlers}
          {...props}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return handlers;
}

const article = (name: string) => screen.getByRole("article", { name });
const en = messages.en.queue;

describe("PickGroups", () => {
  it("has a heading, and says it's loading until the read arrives", () => {
    show({ data: undefined });
    const section = screen.getByRole("region", { name: en.groups.title });
    expect(within(section).getByRole("heading", { level: 2 }).textContent).toBe(en.groups.title);
    expect(section.textContent).toContain(messages.en.common.loading);
  });

  it("shows the read's error in place of the cards", () => {
    show({ data: undefined, error: new Error("boom") });
    expect(screen.getByRole("alert").textContent).toBe(messages.en.errors.internal);
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("shows each group in order, then the catch-all under its default or own name", () => {
    show();
    expect(screen.getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual([
      "Samples",
      "Oils",
      messages.en.pickGroups.catchAllDefault,
    ]);
    cleanup();
    show({ data: cards({ catchAllName: "Bases" }) });
    expect(article("Bases")).toBeTruthy();
  });

  it("dims an empty group, with nothing to press and no filter on tap", async () => {
    const { onFilter } = show();
    const oilsCard = article("Oils");
    expect(oilsCard.className).toContain("opacity-60");
    expect(oilsCard.textContent).toContain(en.groups.noOrders);
    expect(within(oilsCard).queryByRole("button")).toBeNull();
    await userEvent.click(oilsCard);
    expect(onFilter).not.toHaveBeenCalled();
  });

  it("filters the queue from the card's body or its title button, and clears it on a second tap", async () => {
    const { onFilter } = show();
    await userEvent.click(within(article("Samples")).getByText(/2 orders · 4 items/));
    expect(onFilter).toHaveBeenLastCalledWith(samples.id);

    const title = within(article("Samples")).getByRole("button", { name: "Samples" });
    expect(title.getAttribute("aria-pressed")).toBe("false");
    title.focus();
    await userEvent.keyboard("{Enter}");
    expect(onFilter).toHaveBeenLastCalledWith(samples.id);

    cleanup();
    const second = show({ filterKey: CATCH_ALL_KEY });
    const catchAll = article(messages.en.pickGroups.catchAllDefault);
    const pressed = within(catchAll).getByRole("button", { name: /Everything else/ });
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(pressed);
    expect(second.onFilter).toHaveBeenLastCalledWith(null);
  });

  it("selects a card's batch without touching the filter", async () => {
    const { onFilter, onSelect } = show();
    await userEvent.click(
      within(article("Samples")).getByRole("button", { name: en.suggestions.selectThese }),
    );
    expect(onSelect).toHaveBeenCalledWith([ref("a"), ref("b")]);
    expect(onFilter).not.toHaveBeenCalled();
  });

  it("begins picking a one-order card without touching the filter", async () => {
    const { onFilter, onBeginPicking } = show({
      data: cards({ groups: [groupCard(samples, ["a"]), groupCard(null, [])] }),
    });
    await userEvent.click(
      within(article("Samples")).getByRole("button", { name: en.beginPicking }),
    );
    expect(onBeginPicking).toHaveBeenCalledWith(ref("a"));
    expect(onFilter).not.toHaveBeenCalled();
  });

  it("links to the open batch and locks every card's buttons", () => {
    show({ data: cards({ openBatch: { id: "batch-1", number: 42 } }) });
    const samplesCard = article("Samples");
    expect(
      within(samplesCard).getByRole("link", { name: "Finish Batch 42 first" }).getAttribute("href"),
    ).toBe("/pick/batch/batch-1");
    for (const name of [en.suggestions.selectThese, en.suggestions.pickThese]) {
      expect(within(samplesCard).getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
    }
  });

  it("spins only the pressed card when two cards share their first order", async () => {
    show({
      data: cards({
        groups: [groupCard(samples, ["a", "b"]), groupCard(oils, ["a", "c"]), groupCard(null, [])],
      }),
    });
    await userEvent.click(
      within(article("Oils")).getByRole("button", { name: en.suggestions.pickThese }),
    );
    expect(create).toHaveBeenCalledTimes(1);
    const pending = (name: string) =>
      within(article(name))
        .getByRole("button", { name: new RegExp(en.suggestions.pickThese) })
        .hasAttribute("data-pending");
    expect(pending("Oils")).toBe(true);
    expect(pending("Samples")).toBe(false);
  });

  it("offers admins a set-up link while only the catch-all exists", () => {
    show({ data: cards({ groups: [groupCard(null, ["a"])] }), canManageGroups: true });
    expect(screen.getByRole("link", { name: en.groups.setUp }).getAttribute("href")).toBe(
      "/settings/pick-groups",
    );
    cleanup();
    show({ data: cards({ groups: [groupCard(null, ["a"])] }), canManageGroups: false });
    expect(screen.queryByRole("link", { name: en.groups.setUp })).toBeNull();
  });

  it("says when only the oldest Pending orders were grouped", () => {
    show({ data: cards({ truncated: true }) });
    expect(screen.getByRole("status").textContent).toBe("Showing the oldest 500 Pending orders");
  });

  it("is translated", () => {
    show({}, "es");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      messages.es.queue.groups.title,
    );
    expect(article(messages.es.pickGroups.catchAllDefault)).toBeTruthy();
  });
});
