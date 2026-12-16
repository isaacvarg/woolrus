// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrderPackageSummary } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  groupByLabel,
  OrderPackageCard,
  OrderShipmentCard,
  PackagesSummary,
} from "./order-package-card";

// Issue #317: the Overview package card's actions menu, thumbnails, lots and label cost.

const pkg: OrderPackageSummary = {
  id: "p1",
  number: 1,
  kind: "BOX",
  boxName: "Small box",
  weightOz: 12,
  dimensions: null,
  outerDimensions: null,
  units: 3,
  items: [
    {
      orderItemId: "i1",
      name: "Wool",
      imageUrl: "https://shop.example.test/wool.jpg",
      quantity: 2,
      needsLot: true,
      lots: [
        {
          id: "l1",
          lotNumber: "A12A0124",
          lumexiaLotId: null,
          quantity: 2,
          status: "VALID",
          isDefault: true,
        },
      ],
    },
    { orderItemId: "i2", name: "Yarn", imageUrl: null, quantity: 1, needsLot: false, lots: [] },
  ],
  liveLabel: true,
  labelCost: { amountCents: 845, currency: "USD" },
  labelBoxes: [1],
  labelService: "Ground Advantage",
  trackingNumber: null,
  discarded: false,
  noteCount: 2,
};

function show(overrides: Partial<OrderPackageSummary> = {}, onAddNote = vi.fn()) {
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <ul>
        <OrderPackageCard pkg={{ ...pkg, ...overrides }} summary={null} onAddNote={onAddNote} />
      </ul>
    </NextIntlClientProvider>,
  );
  return screen.getByTestId("order-package");
}

afterEach(cleanup);

describe("OrderPackageCard", () => {
  it("shows the contents collapsed as thumbnails with quantities, without names or lots", () => {
    const card = show();
    const toggle = within(card).getByRole("button", { name: "Contents of package 1" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelectorAll("img")).toHaveLength(1);
    expect(toggle.textContent).toBe("×2×1");
    expect(within(card).queryByTestId("order-package-items")).toBeNull();
    expect(within(card).queryByTestId("lot-list")).toBeNull();
  });

  it("expands to names ×qty and lots, and collapses again", async () => {
    const user = userEvent.setup();
    const card = show();
    const toggle = within(card).getByRole("button", { name: "Contents of package 1" });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByTestId("order-package-items").textContent).toBe("Wool ×2Yarn ×1");
    expect(within(card).getByTestId("lot-list").textContent).toContain("A12A0124");
    await user.click(toggle);
    expect(within(card).queryByTestId("order-package-items")).toBeNull();
  });

  it("shows the live label's price in place of a Label badge", () => {
    const card = show({ labelCost: { amountCents: 845, currency: "CAD" } });
    const cost = within(card).getByTestId("order-package-label-cost");
    expect(cost.textContent).toContain("CA$8.45");
    expect(within(cost).getByText("Label cost: CA$8.45")).toBeTruthy();
  });

  it("says Label when the live label's price is unknown, and nothing without a label", () => {
    show({ labelCost: null });
    expect(screen.getByTestId("order-package-label-cost").textContent).toBe("Label");
    cleanup();
    show({ liveLabel: false, labelCost: null });
    expect(screen.queryByTestId("order-package-label-cost")).toBeNull();
  });

  it("names its label's service and tracking number", () => {
    show({ trackingNumber: "1Z1" });
    expect(screen.getByTestId("order-package-label").textContent).toBe(
      "Ground Advantage · Tracking 1Z1",
    );
    cleanup();
    show({ liveLabel: false, labelService: null });
    expect(screen.queryByTestId("order-package-label")).toBeNull();
  });

  it("keeps the note count visible and offers Add note from the actions menu, not a + button", async () => {
    const user = userEvent.setup();
    const onAddNote = vi.fn();
    const card = show({}, onAddNote);
    expect(within(card).getByRole("img", { name: "2 notes" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /Add a note/ })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Actions for package 1" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add note" }));
    expect(onAddNote).toHaveBeenCalledOnce();
  });
});

// Issue #357: packages on one label are shown together, its service and price once.
describe("packages that ship together", () => {
  const pair = [
    { ...pkg, id: "p2", number: 2, labelBoxes: [2, 3], trackingNumber: "1Z2" },
    { ...pkg, id: "p3", number: 3, labelBoxes: [2, 3], trackingNumber: "1Z3", labelCost: null },
  ];
  const wrap = (node: ReactNode) =>
    render(
      <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
        {node}
      </NextIntlClientProvider>,
    );

  it("groups only packages that share a live label", () => {
    const loose = { ...pkg, id: "p4", number: 4, liveLabel: false, labelBoxes: [] };
    const keys = groupByLabel([pkg, ...pair, loose]).map((s) => s.packages.map((p) => p.number));
    expect(keys).toEqual([[1], [2, 3], [4]]);
  });

  it("shows the label's service and price once, and each package's own tracking number", () => {
    wrap(
      <ul>
        <OrderShipmentCard packages={pair}>
          {pair.map((p) => (
            <OrderPackageCard key={p.id} pkg={p} summary={null} grouped onAddNote={vi.fn()} />
          ))}
        </OrderShipmentCard>
      </ul>,
    );
    const card = screen.getByTestId("order-shipment");
    expect(card.textContent).toContain("Packages 2 + 3Ship together on 1 labelGround Advantage");
    expect(within(card).getAllByTestId("order-package-label-cost")).toHaveLength(1);
    expect(
      within(card)
        .getAllByTestId("order-package-label")
        .map((p) => p.textContent),
    ).toEqual(["Tracking 1Z2", "Tracking 1Z3"]);
  });

  it("totals the labels, leaving the total out when a price is unknown", () => {
    wrap(<PackagesSummary packages={[pkg, ...pair]} />);
    expect(screen.getByTestId("packages-summary").textContent).toBe(
      "3 packages · 2 labels · $16.90 total",
    );
    cleanup();
    wrap(<PackagesSummary packages={[{ ...pkg, labelCost: null }, ...pair]} />);
    expect(screen.getByTestId("packages-summary").textContent).toBe("3 packages · 2 labels");
    cleanup();
    wrap(<PackagesSummary packages={[{ ...pkg, liveLabel: false, labelBoxes: [] }]} />);
    expect(screen.queryByTestId("packages-summary")).toBeNull();
  });
});
