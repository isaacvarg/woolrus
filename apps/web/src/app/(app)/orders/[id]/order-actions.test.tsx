// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrderAction, OrderView } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrderBar, primaryStep } from "./order-actions";

// Issue #321: one sticky bar with the claim chip, one primary button for the stage's next step and
// a More menu with the rest, Cancel order last. Only server-allowed actions appear.

vi.mock("@/lib/orpc", () => ({
  client: { orders: {} },
  orpc: { orders: { key: () => ["orders"] } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(cleanup);

const me = "0199e6a0-0000-7000-8000-00000000000a";

function order(over: Partial<OrderView> = {}): OrderView {
  return {
    id: "0199e6a0-0000-7000-8000-000000000001",
    number: "1234",
    status: "PENDING",
    priority: 0,
    holdReason: null,
    heldFromStatus: null,
    claim: null,
    externalChange: null,
    allVoided: false,
    version: 3,
    allowedActions: [],
    zone: { id: "0199e6a0-0000-7000-8000-0000000000z1", name: "Standard" },
    combined: null,
    ...over,
  } as unknown as OrderView;
}

const allowing = (actions: OrderAction[], over: Partial<OrderView> = {}) =>
  order({ allowedActions: actions, ...over });

function show(o: OrderView, canPrintInvoice = false) {
  const queryClient = new QueryClient();
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <QueryClientProvider client={queryClient}>
        <OrderBar order={o} userId={me} canPrintInvoice={canPrintInvoice} />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

describe("primaryStep", () => {
  it("leads with Begin Picking or Resume when the server allows them", () => {
    expect(primaryStep(allowing(["beginPicking"])).primary).toEqual({
      kind: "move",
      action: "beginPicking",
    });
    expect(primaryStep(allowing(["resume"], { status: "ON_HOLD" })).primary).toEqual({
      kind: "move",
      action: "resume",
    });
  });

  it("sends a Picking or Packing order to its screen and leaves Complete for the menu", () => {
    const picking = primaryStep(allowing(["completePicking"], { status: "PICKING" }));
    expect(picking.primary).toMatchObject({ kind: "screen", label: "order.openPickScreen" });
    expect(picking.others).toEqual(["completePicking"]);
    const packing = primaryStep(order({ status: "PACKING" }));
    expect(packing.primary).toMatchObject({ kind: "screen", label: "order.openPackScreen" });
  });

  it("makes Complete QA the primary step in QA, and completes nothing once all is voided", () => {
    expect(primaryStep(allowing(["completeQa"], { status: "QA" })).primary).toEqual({
      kind: "move",
      action: "completeQa",
    });
    expect(
      primaryStep(allowing(["completeQa"], { status: "QA", allVoided: true })).primary,
    ).toBeNull();
  });
});

describe("OrderBar", () => {
  it("shows the number and badges, and Unclaimed with Claim when the order is free", () => {
    show(allowing(["claim", "beginPicking"]));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("1234");
    expect(screen.getByTestId("order-status").textContent).toBe("Pending");
    expect(screen.getByTestId("order-zone").textContent).toBe("Standard");
    const chip = screen.getByTestId("claim-chip");
    expect(chip.textContent).toContain("Unclaimed");
    expect(within(chip).getByRole("button", { name: "Claim" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Begin Picking" })).toBeTruthy();
  });

  it("names the claimer on the chip, with Release for the holder", () => {
    const claim = { userId: me, userName: "Ana Ruiz", at: new Date() };
    show(allowing(["release"], { status: "PICKING", claim }));
    const chip = screen.getByTestId("claim-chip");
    expect(chip.textContent).toContain("Claimed by");
    expect(chip.textContent).toContain("Ana Ruiz");
    expect(chip.textContent).toContain("AR");
    expect(within(chip).getByRole("button", { name: "Release" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open pick screen" })).toBeTruthy();
  });

  it("has no More menu when nothing else is allowed", () => {
    show(allowing(["beginPicking"]));
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });

  it("lists only allowed actions in the More menu, Cancel order last after a separator", async () => {
    const user = userEvent.setup();
    show(allowing(["hold", "moveZone", "combine", "forceStatus", "cancel"]), true);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Hold",
      "Move to zone",
      "Combine with…",
      "Force status",
      "Print invoice",
      "Cancel order",
    ]);
    expect(within(menu).getByRole("separator")).toBeTruthy();
    // Red only inside its confirmation dialog.
    expect(items.at(-1)?.className).not.toContain("text-error");
    expect(items[4]?.getAttribute("href")).toBe(
      "/print/orders/0199e6a0-0000-7000-8000-000000000001/invoice?print=1",
    );
  });

  it("leaves out what the server doesn't allow", async () => {
    const user = userEvent.setup();
    show(allowing(["hold"]));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Hold"]);
  });

  it("opens each action's dialog from the menu, by keyboard too", async () => {
    const user = userEvent.setup();
    show(allowing(["hold", "cancel"]));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Cancel order" }));
    const cancel = screen.getByRole("dialog", { name: "Cancel this order" });
    expect(within(cancel).getByRole("button", { name: "Cancel order" }).className).toContain(
      "btn-error",
    );
    await user.click(within(cancel).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    screen.getByRole("button", { name: "More actions" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Put this order on hold" })).toBeTruthy();
  });
});
