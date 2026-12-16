// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  OrderShipment,
  PackageShipping,
  ShippingRateView,
  ShipToView,
} from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShipmentCard, Shipments, ShipTo } from "./order-shipping";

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

const shipment = (over: Partial<OrderShipment> = {}): OrderShipment => {
  const { ratesStatus, ratesFetchedAt, rateErrors, rates, selectionReason, selectionNote } = pkg();
  return {
    key: "1",
    packageNumbers: [1],
    label: null,
    ratesStatus,
    ratesFetchedAt,
    rateErrors,
    rates,
    selectionReason,
    selectionNote,
    ...over,
  };
};

const label = (boxes: [number, string][]): NonNullable<OrderShipment["label"]> => ({
  id: "l1",
  status: "ACTIVE",
  provider: "SHIPSTATION",
  carrierName: "UPS",
  serviceName: "UPS Ground",
  price: { amountCents: 9098, currency: "USD" },
  boxes: boxes.map(([number, trackingNumber]) => ({ number, trackingNumber })),
});

/** Packages 2 and 3 on one label, each with its own quote. */
const pair = {
  packages: [
    pkg({ id: "p2", number: 2, rates: [rate("s2", { amountCents: 4385, cheapest: true })] }),
    pkg({ id: "p3", number: 3, rates: [rate("s3", { amountCents: 4713, cheapest: true })] }),
  ],
  shipment: shipment({
    key: "2+3",
    packageNumbers: [2, 3],
    label: label([
      [2, "1Z2"],
      [3, "1Z3"],
    ]),
    rates: [rate("g", { selected: true, expired: true, amountCents: 9098, deliveryDays: 5 })],
  }),
};

function show(node: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

afterEach(cleanup);

describe("ShipmentCard", () => {
  it("shows only the chosen service, with every quote behind a toggle", async () => {
    show(<ShipmentCard shipment={shipment()} packages={[pkg()]} />);
    const chosen = screen.getByTestId("chosen-rate");
    for (const text of ["ShipStation", "USPS", "Ground Advantage", "3 days"]) {
      expect(chosen.textContent).toContain(text);
    }
    expect(screen.getByTestId("shipment-price").textContent).toBe("$5.58");
    expect(screen.queryByRole("table", { name: "Rates for package 1" })).toBeNull();
    expect(screen.getByTestId("package-weight")).toBeTruthy();

    const toggle = screen.getByRole("button", { name: "Show all 2 quotes" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Hide quotes");
    const table = screen.getByRole("table", { name: "Rates for package 1" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(
      document.getElementById(toggle.getAttribute("aria-controls") ?? "")?.contains(table),
    ).toBe(true);

    await userEvent.click(toggle);
    expect(screen.queryByRole("table", { name: "Rates for package 1" })).toBeNull();
  });

  it("badges the chosen rate when it has expired", () => {
    show(
      <ShipmentCard
        shipment={shipment({ rates: [rate("b", { selected: true, expired: true })] })}
        packages={[pkg()]}
      />,
    );
    expect(screen.getByTestId("chosen-rate").textContent).toContain("Expired");
  });

  it("shows the full table, with no toggle, when no rate is selected", () => {
    show(
      <ShipmentCard shipment={shipment({ rates: [rate("a"), rate("b")] })} packages={[pkg()]} />,
    );
    expect(screen.queryByTestId("chosen-rate")).toBeNull();
    expect(screen.queryByRole("button", { name: /quotes/ })).toBeNull();
    const table = screen.getByRole("table", { name: "Rates for package 1" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
  });

  it("keeps rate errors, the stale warning and the selection reason in view while collapsed", () => {
    show(
      <ShipmentCard
        packages={[pkg()]}
        shipment={shipment({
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

// Issue #357: packages on one label.
describe("a shipment of several packages", () => {
  it("shows the label bought, its service and price once, and each package's tracking", () => {
    show(<ShipmentCard {...pair} />);
    const card = screen.getByTestId("shipment");
    for (const text of ["Packages 2 + 3", "1 label, 2 packages", "Label bought", "UPS Ground"]) {
      expect(card.textContent).toContain(text);
    }
    expect(screen.getByTestId("shipment-price").textContent).toBe("$90.98");
    const boxes = screen.getAllByTestId("shipment-package").map((b) => b.textContent);
    expect(boxes[0]).toContain("Tracking 1Z2");
    expect(boxes[1]).toContain("Tracking 1Z3");
  });

  it("hides quotes and expiry once bought, and compares with separate labels on request", async () => {
    show(<ShipmentCard {...pair} />);
    expect(screen.queryByRole("table")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show the 1 quote" }));
    expect(screen.getByRole("table", { name: "Rates for packages 2 + 3" })).toBeTruthy();
    expect(screen.getByTestId("shipment").textContent).not.toContain("Expire");
    expect(screen.getByTestId("separately").textContent).toBe(
      "If shipped separately$90.98Package 2 · Service s2$43.85Package 3 · Service s3$47.13",
    );
  });

  it("drops the stale warning and rate errors once the label is bought", () => {
    show(
      <ShipmentCard
        packages={pair.packages}
        shipment={{
          ...pair.shipment,
          ratesStatus: "STALE",
          rateErrors: [{ provider: "SHIPSTATION", messageKey: "errors.internal", params: {} }],
        }}
      />,
    );
    expect(screen.queryByTestId("rate-errors")).toBeNull();
    expect(screen.queryByText(/The package changed after/)).toBeNull();
  });

  it("totals the shipments, counting labels only when all are bought", () => {
    const packages = [pkg(), ...pair.packages];
    show(<Shipments shipping={{ packages, shipments: [shipment(), pair.shipment] }} />);
    expect(screen.getByTestId("shipments-summary").textContent).toBe("2 shipments · $96.56 total");
    cleanup();
    show(<Shipments shipping={{ packages: pair.packages, shipments: [pair.shipment] }} />);
    expect(screen.getByTestId("shipments-summary").textContent).toBe("1 label · $90.98 total");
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
