// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PackageShipping, ShippingRateView, ShipToView } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PackageRates, ShipTo } from "./order-shipping";

// Issue #318: the order's Shipping tab shows the chosen service, with every quote behind a toggle,
// and the ship-to card drops its "Not checked" badge.

vi.mock("@/lib/orpc", () => ({
  orpc: {
    settings: {
      public: {
        queryOptions: () => ({ queryKey: ["settings"], queryFn: () => new Promise(() => {}) }),
      },
    },
  },
  client: {},
}));

const rate = (id: string, over: Partial<ShippingRateView> = {}): ShippingRateView => ({
  id,
  provider: "SHIPSTATION",
  carrierName: "USPS",
  serviceName: `Service ${id}`,
  amountCents: 547,
  currency: "USD",
  deliveryDays: 3,
  estimatedDeliveryAt: null,
  guaranteed: false,
  expiresAt: null,
  expired: false,
  selected: false,
  quoteOnly: false,
  cheapest: false,
  ...over,
});

const pkg = (over: Partial<PackageShipping> = {}): PackageShipping => ({
  id: "p1",
  number: 1,
  kind: "BOX",
  boxName: "Medium",
  weightOz: 9,
  dimensions: { lengthIn: 10, widthIn: 8, heightIn: 6 },
  outerDimensions: null,
  ratesStatus: "READY",
  ratesFetchedAt: null,
  rateErrors: [],
  rates: [
    rate("a", { provider: "BRIDGE_SOURCE", quoteOnly: true, amountCents: 547 }),
    rate("b", { selected: true, amountCents: 558, serviceName: "Ground Advantage" }),
  ],
  selectionReason: null,
  selectionNote: null,
  ...over,
});

function show(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(cleanup);

describe("PackageRates", () => {
  it("shows only the chosen service, with every quote behind a toggle", async () => {
    show(<PackageRates pkg={pkg()} />);
    const chosen = screen.getByTestId("chosen-rate");
    for (const text of ["ShipStation", "USPS", "Ground Advantage", "$5.58", "3 days"]) {
      expect(chosen.textContent).toContain(text);
    }
    expect(screen.queryByRole("table", { name: "Rates for package 1" })).toBeNull();
    expect(screen.getByTestId("package-weight")).toBeTruthy();

    const toggle = screen.getByRole("button", { name: "Show all 2 quotes" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Hide quotes");
    const table = screen.getByRole("table", { name: "Rates for package 1" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(table.id).toBe(toggle.getAttribute("aria-controls"));

    await userEvent.click(toggle);
    expect(screen.queryByRole("table", { name: "Rates for package 1" })).toBeNull();
  });

  it("badges the chosen rate when it has expired", () => {
    show(<PackageRates pkg={pkg({ rates: [rate("b", { selected: true, expired: true })] })} />);
    expect(screen.getByTestId("chosen-rate").textContent).toContain("Expired");
  });

  it("shows the full table, with no toggle, when no rate is selected", () => {
    show(<PackageRates pkg={pkg({ rates: [rate("a"), rate("b")] })} />);
    expect(screen.queryByTestId("chosen-rate")).toBeNull();
    expect(screen.queryByRole("button", { name: /quotes/ })).toBeNull();
    const table = screen.getByRole("table", { name: "Rates for package 1" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
  });

  it("keeps rate errors, the stale warning and the selection reason in view while collapsed", () => {
    show(
      <PackageRates
        pkg={pkg({
          ratesStatus: "STALE",
          rateErrors: [{ provider: "SHIPSTATION", messageKey: "errors.internal", params: {} }],
          selectionReason: "FASTER_DELIVERY",
        })}
      />,
    );
    expect(screen.getByTestId("chosen-rate")).toBeTruthy();
    expect(screen.getByText(/The package changed after its rates were fetched/)).toBeTruthy();
    expect(screen.getByTestId("rate-errors").textContent).toContain("ShipStation: no rates.");
    expect(screen.getByTestId("order-rate-reason").textContent).toBe(
      "Why not the cheapest: Faster delivery",
    );
  });
});

describe("ShipTo", () => {
  const address = {
    name: "Ana",
    address1: "1 Main Street",
    city: "Austin",
    state: "TX",
    postalCode: "78702",
    country: "US",
  };
  const shipTo = (over: Partial<ShipToView>): ShipToView => ({
    status: "UNCHECKED",
    address,
    original: null,
    messages: [],
    checkedAt: null,
    ...over,
  });

  it("has no Not checked badge, only the line saying no provider checked it", () => {
    show(<ShipTo shipTo={shipTo({})} />);
    const card = screen.getByTestId("ship-to");
    expect(card.textContent).not.toContain("Not checked");
    expect(card.textContent).toContain("No shipping provider checked this address.");
  });

  it("still badges a checked address", () => {
    show(<ShipTo shipTo={shipTo({ status: "VERIFIED" })} />);
    expect(screen.getByTestId("ship-to").querySelector(".badge")?.textContent).toBe(
      messages.en.orderShipping.shipToStatus.VERIFIED,
    );
  });
});
