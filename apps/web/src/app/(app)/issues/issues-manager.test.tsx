// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { IssueRow } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuesManager, type IssuesTab } from "./issues-manager";

// SPEC-exceptions "UI", `issues`: opens on Open, one fact per cell, the whole row opens the drawer.

const row = {
  id: "issue-1",
  orderId: "order-1",
  orderNumber: "1042",
  customerName: "Harbor Cafe",
  type: "DAMAGED_ITEM",
  severity: "CRITICAL",
  status: "OPEN",
  description: "Leaking bottle",
  responsible: { id: "user-1", name: "Dana" },
  createdAt: new Date(Date.now() - 2 * 3_600_000),
} as IssueRow;

vi.mock("@/lib/orpc", () => ({
  orpc: {
    issues: {
      list: {
        infiniteOptions: ({ input }: { input: (cursor?: string) => { status: string } }) => ({
          queryKey: ["issues", input().status],
          queryFn: async () => ({ rows: [row], nextCursor: null }),
          initialPageParam: undefined,
          getNextPageParam: () => undefined,
        }),
      },
      counts: {
        queryOptions: () => ({
          queryKey: ["counts"],
          queryFn: async () => ({ open: 4, openCritical: 1 }),
        }),
      },
    },
  },
}));
vi.mock("./issue-drawer", () => ({
  IssueDrawer: ({ issueId }: { issueId: string }) => <div data-testid="drawer">{issueId}</div>,
}));

beforeEach(() => window.history.replaceState(null, "", "/issues"));
afterEach(cleanup);

function show(initialTab: IssuesTab = "open") {
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <QueryClientProvider client={new QueryClient()}>
        <IssuesManager
          canResolve
          canDelete
          canExport={false}
          canWriteCustomer={false}
          userId={null}
          initialTab={initialTab}
          initialIssueId={null}
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return screen.findByTestId("issue-row");
}

const headers = () => screen.getAllByRole("columnheader").map((h) => h.textContent);

describe("IssuesManager", () => {
  it("lists Open first with its count, and names the responsible user there", async () => {
    await show();
    expect(await screen.findByRole("tab", { name: "Open (4)" })).toBeDefined();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Open (4)",
      "Resolved",
      "All",
    ]);
    expect(headers()).toContain("Responsible");
    expect(headers()).not.toContain("Status");
  });

  it("shows the status instead on the other tabs and keeps the tab in the URL", async () => {
    await show();
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    await screen.findByTestId("issue-row");
    expect(headers()).toContain("Status");
    expect(headers()).not.toContain("Responsible");
    expect(window.location.search).toBe("?tab=all");
  });

  it("opens the drawer from any cell", async () => {
    const tr = await show();
    fireEvent.click(within(tr).getByText("Leaking bottle"));
    expect(screen.getByTestId("drawer").textContent).toBe("issue-1");
    expect(window.location.search).toBe("?issue=issue-1");
  });

  it("opens the drawer from the type button", async () => {
    const tr = await show();
    fireEvent.click(within(tr).getByRole("button", { name: "Damaged item" }));
    expect(screen.getByTestId("drawer")).toBeDefined();
  });

  it("leaves the order link to open the order", async () => {
    const tr = await show();
    const link = within(tr).getByRole("link", { name: "#1042" });
    link.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(link);
    expect(screen.queryByTestId("drawer")).toBeNull();
  });
});
