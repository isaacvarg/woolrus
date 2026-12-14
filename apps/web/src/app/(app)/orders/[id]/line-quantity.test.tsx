// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { LineQuantity } from "./line-quantity";

// Issue #314: one Qty column on the order's items table, in place of Ordered and Active.

function show(ordered: number, active: number, returned?: number) {
  render(
    <NextIntlClientProvider locale="en" messages={messages.en}>
      <LineQuantity ordered={ordered} active={active} returned={returned} />
    </NextIntlClientProvider>,
  );
  return screen.getByTestId("line-quantity");
}

afterEach(cleanup);

describe("LineQuantity", () => {
  it("shows only the ordered quantity when nothing is voided", () => {
    const cell = show(5, 5);
    expect(cell.textContent).toBe("5");
    expect(cell.querySelector("s")).toBeNull();
  });

  it("strikes the ordered quantity and shows what is left and how many are voided", () => {
    const cell = show(5, 3);
    expect(cell.querySelector("s")?.textContent).toBe("5");
    expect(screen.getByTestId("line-quantity-active").textContent).toBe("3");
    expect(screen.getByTestId("line-quantity-voided").textContent).toBe("2 voided");
  });

  it("tells screen readers the ordered, voided and remaining quantities", () => {
    show(5, 3);
    expect(screen.getByText("5 ordered, 2 voided, 3 to ship")).toBeTruthy();
    // The visual parts are hidden from screen readers so the sentence isn't read twice.
    expect(screen.getByTestId("line-quantity-active").closest("[aria-hidden]")).not.toBeNull();
  });

  it("notes returned units under the quantity", () => {
    show(5, 5, 2);
    expect(screen.getByTestId("line-quantity-returned").textContent).toBe("2 returned");
  });

  it("reads returned units aloud next to voided ones", () => {
    show(5, 3, 1);
    const note = screen.getByTestId("line-quantity-returned");
    expect(note.textContent).toBe("1 returned");
    expect(note.closest("[aria-hidden]")).toBeNull();
  });

  it("shows nothing about returns when none are returned", () => {
    show(5, 5, 0);
    expect(screen.queryByTestId("line-quantity-returned")).toBeNull();
  });
});
