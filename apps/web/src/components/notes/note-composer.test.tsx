// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { NoteComposer } from "./note-composer";

// Issue #319: the Notes tab's New note form is its own titled card, the media buttons share one row,
// and the customer hint sits behind an info tooltip while still describing the switch.

function show(props: Partial<Parameters<typeof NoteComposer>[0]> = {}) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={messages.en}>
        <NoteComposer orderId="order-1" canWriteCustomer {...props} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe("NoteComposer", () => {
  it("is a form labelled by its New note heading when given one", () => {
    show({ heading: "New note" });
    const heading = screen.getByRole("heading", { name: "New note", level: 3 });
    const form = screen.getByRole("form", { name: "New note" });
    expect(form.contains(heading)).toBe(true);
    expect(within(form).getByRole("textbox", { name: "Note" })).toBeTruthy();
  });

  it("has no heading of its own in a dialog, which titles it", () => {
    show();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Note" })).toBeTruthy();
  });

  it("puts Take photo, Choose photos and Record voice in one row", () => {
    show({ heading: "New note" });
    const row = screen.getByTestId("note-media");
    for (const name of ["Take photo", "Choose photos", "Record voice"]) {
      expect(within(row).getByRole("button", { name }).closest("[data-testid]")).toBe(row);
    }
  });

  it("keeps the customer hint as the switch's description, behind an info button", () => {
    show({ heading: "New note" });
    const hint = messages.en.notes.customerVisibleHint;
    const toggle = screen.getByRole("switch", { name: "Visible to the customer" });
    const description = document.getElementById(toggle.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe(hint);
    // Shown only when the tooltip opens.
    expect(description?.hidden).toBe(true);
    expect(
      screen.getByRole("button", { name: messages.en.notes.customerVisibleInfo }),
    ).toBeTruthy();
  });
});
