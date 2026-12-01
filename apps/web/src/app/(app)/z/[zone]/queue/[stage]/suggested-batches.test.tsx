// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BatchSuggestion } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuggestionCard } from "./suggested-batches";

// SPEC-picking A2 "Suggestion card layout", criterion 23: a title, one line of shared products,
// the orders behind a closed disclosure, and the buttons. No stats line.

vi.mock("@/lib/orpc", () => ({ orpc: {}, client: {} }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(cleanup);

const wrap = (ui: ReactNode, locale: "en" | "es" = "en") =>
  render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );

const suggestion = (overrides: Partial<BatchSuggestion> = {}): BatchSuggestion => ({
  orders: [
    { id: "a", number: "1001", version: 1 },
    { id: "b", number: "1002", version: 1 },
    { id: "c", number: "1003", version: 1 },
  ],
  units: 40,
  stops: 7,
  weightOz: 1234,
  missingWeightCount: 2,
  overWeight: false,
  oldest: { number: "1001", orderedAt: new Date(2000, 0, 1) },
  shared: [
    { key: "k1", name: "Body Spray Base 7.5 lb", units: 3, orders: 3 },
    { key: "k2", name: "Sprayable Lotion 4 oz", units: 5, orders: 2 },
    { key: "k3", name: "Room Spray", units: 2, orders: 2 },
  ],
  ...overrides,
});

const card = (s: BatchSuggestion, openBatch: { id: string; number: number } | null = null) =>
  wrap(
    <SuggestionCard
      suggestion={s}
      label="Suggested batch 1"
      openBatch={openBatch}
      actions={<button type="button">Pick these</button>}
    />,
  );

describe("SuggestionCard", () => {
  it("titles the card with its orders and items, and shows no stats line", () => {
    card(suggestion());
    const article = screen.getByRole("article", { name: "Suggested batch 1" });
    expect(within(article).getByRole("heading", { level: 3 })).toHaveProperty(
      "textContent",
      "3 orders · 40 items",
    );
    const text = article.textContent ?? "";
    // 7 stops, 1234 oz (77 lb 2 oz), 2 lines without a weight, oldest #1001: none on the card.
    expect(text).not.toMatch(/stops?\b|weight incomplete|Oldest|77 lb|Over cart weight/);
  });

  it("puts the over cart weight badge beside the title when flagged", () => {
    card(suggestion({ overWeight: true }));
    const heading = screen.getByRole("heading", { level: 3 });
    expect(heading.parentElement?.textContent).toContain("Over cart weight");
  });

  it("lists the first two shared products on one line, then +n more", () => {
    card(suggestion());
    const line = screen.getByTestId("suggestion-shared");
    expect(line.textContent).toBe(
      "Shares: Body Spray Base 7.5 lb ×3 · Sprayable Lotion 4 oz ×5+1 more",
    );
  });

  it("hides the orders until the disclosure opens, then lists them with the full shared list", async () => {
    card(suggestion());
    const chip = screen.getByText("#1002");
    expect(chip.closest("details")?.open).toBe(false);

    await userEvent.click(screen.getByText("3 orders", { selector: "summary" }));
    expect(chip.closest("details")?.open).toBe(true);
    const details = chip.closest("details") as HTMLElement;
    expect(within(details).getByText("Body Spray Base 7.5 lb ×3 in 3 orders")).toBeTruthy();
    expect(within(details).getByText("Room Spray ×2 in 2 orders")).toBeTruthy();
  });

  it("leaves the shared line out when the orders share nothing", () => {
    card(suggestion({ shared: [] }));
    expect(screen.queryByTestId("suggestion-shared")).toBeNull();
  });

  it("links to the open batch beside the actions", () => {
    card(suggestion(), { id: "batch-1", number: 42 });
    const link = screen.getByRole("link", { name: "Finish Batch 42 first" });
    expect(link.getAttribute("href")).toBe("/pick/batch/batch-1");
  });

  it("is translated", () => {
    wrap(
      <SuggestionCard suggestion={suggestion()} label="Lote" openBatch={null} actions={null} />,
      "es",
    );
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("3 pedidos · 40 artículos");
    expect(screen.getByTestId("suggestion-shared").textContent).toContain("+1 más");
  });
});
