// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PickLine } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PickCard } from "./pick-card";

// Issue #335, as packing does it: a tap on a card counts one unit, not the whole line. A card with
// nothing left to pick can't be tapped; − takes one back, and "Pick all" fills the rest.

afterEach(cleanup);

const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

function line(overrides: Partial<PickLine> = {}): PickLine {
  return {
    id: "line-1",
    name: "Lavender soap",
    sku: "SOAP-1",
    imageUrl: null,
    attributes: [],
    binLocation: null,
    quantity: 6,
    pickedQuantity: 0,
    pickStatus: "PENDING",
    substitutionNote: null,
    pickedBy: null,
    pickedAt: null,
    noteCount: 0,
    ...overrides,
  };
}

function renderCard(l: PickLine, disabled = false) {
  const onWrite = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={messages.en}>
      <ul>
        <PickCard line={l} disabled={disabled} flash={null} onWrite={onWrite} menu={null} />
      </ul>
    </NextIntlClientProvider>,
  );
  return { onWrite, card: screen.getByRole("button", { name: /^Lavender soap/ }) };
}

describe("PickCard", () => {
  it("counts one unit per tap", async () => {
    const { onWrite, card } = renderCard(line({ pickedQuantity: 2 }));
    await userEvent.click(card);
    expect(onWrite).toHaveBeenCalledWith(3);
  });

  it("picks a line of one with a tap", async () => {
    const { onWrite, card } = renderCard(line({ quantity: 1 }));
    await userEvent.click(card);
    expect(onWrite).toHaveBeenCalledWith(1);
  });

  it("can't be tapped once nothing is left to pick", async () => {
    const { onWrite, card } = renderCard(line({ pickedQuantity: 6, pickStatus: "PICKED" }));
    expect(isDisabled(card)).toBe(true);
    await userEvent.click(card);
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("takes one back with −, also on a line of one", async () => {
    const { onWrite } = renderCard(line({ quantity: 1, pickedQuantity: 1, pickStatus: "PICKED" }));
    await userEvent.click(screen.getByRole("button", { name: "One fewer Lavender soap" }));
    expect(onWrite).toHaveBeenCalledWith(0);
  });

  it("fills the rest with Pick all", async () => {
    const { onWrite } = renderCard(line({ pickedQuantity: 2 }));
    const all = screen.getByRole("button", { name: "Pick all of Lavender soap" });
    expect(all.textContent).toContain("Pick all (4 left)");
    await userEvent.click(all);
    expect(onWrite).toHaveBeenCalledWith(6);
  });

  it("has no + button and no Pick all on a line of one", () => {
    renderCard(line({ quantity: 1 }));
    expect(screen.queryByRole("button", { name: "One more Lavender soap" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pick all/ })).toBeNull();
  });

  it("disables − and Pick all when they'd change nothing", () => {
    renderCard(line());
    expect(isDisabled(screen.getByRole("button", { name: "One fewer Lavender soap" }))).toBe(true);
    cleanup();
    renderCard(line({ pickedQuantity: 6, pickStatus: "PICKED" }));
    expect(isDisabled(screen.getByRole("button", { name: "Pick all of Lavender soap" }))).toBe(
      true,
    );
  });

  it("is read-only when the viewer can't pick", () => {
    const { card } = renderCard(line({ pickedQuantity: 1 }), true);
    expect(isDisabled(card)).toBe(true);
    expect(isDisabled(screen.getByRole("button", { name: "One fewer Lavender soap" }))).toBe(true);
    expect(isDisabled(screen.getByRole("button", { name: "Pick all of Lavender soap" }))).toBe(
      true,
    );
  });
});
