// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { OrderLine } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { LineWorkers } from "./line-workers";

// Issue #316: who picked, packed and QA'd each line, as avatars with a popover of the details.

const ada = { id: "0193c0de-0000-7000-8000-0000000000a1", name: "Ada Lovelace", avatarUrl: null };
const bo = { id: "0193c0de-0000-7000-8000-0000000000b2", name: "Bo Diddley", avatarUrl: null };
const at = new Date(Date.UTC(2026, 11, 3, 15, 30));

const line = (over: Partial<OrderLine> = {}): OrderLine => ({
  id: "0193c0de-0000-7000-8000-000000000011",
  name: "Wool",
  sku: null,
  imageUrl: null,
  quantity: 3,
  activeQuantity: 3,
  physical: true,
  floor: true,
  soldAsId: null,
  kit: null,
  insert: null,
  resolution: null,
  kitOutOfDate: null,
  pickStatus: "PENDING",
  pickedQuantity: 0,
  substitutionNote: null,
  pickedBy: null,
  pickedAt: null,
  packedBy: [],
  qaBy: [],
  attributes: [],
  noteCount: 0,
  ...over,
});

const worked = line({
  pickStatus: "PICKED",
  pickedQuantity: 3,
  pickedBy: ada,
  pickedAt: at,
  packedBy: [
    { user: ada, at, quantity: 2 },
    { user: bo, at, quantity: 1 },
  ],
  qaBy: [{ user: bo, at, quantity: 3 }],
});

function show(l: OrderLine) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <LineWorkers line={l} />
    </NextIntlClientProvider>,
  );
}

afterEach(cleanup);

describe("LineWorkers", () => {
  it("stacks an avatar per person per stage done", () => {
    show(worked);
    const button = screen.getByRole("button", { name: "Who worked on Wool" });
    expect(
      within(button)
        .getAllByRole("img")
        .map((img) => img.getAttribute("aria-label")),
    ).toEqual(["Ada Lovelace", "Ada Lovelace", "Bo Diddley", "Bo Diddley"]);
  });

  it("shows only the stages reached, and nothing before picking or for non-physical lines", () => {
    show(line({ pickStatus: "PICKED", pickedQuantity: 3, pickedBy: ada, pickedAt: at }));
    expect(
      within(screen.getByRole("button"))
        .getAllByRole("img")
        .map((i) => i.getAttribute("aria-label")),
    ).toEqual(["Ada Lovelace"]);
    cleanup();

    const { container } = show(line());
    expect(container.textContent).toBe("");
    cleanup();

    const rush = show(line({ ...worked, physical: false, floor: false }));
    expect(rush.container.textContent).toBe("");
  });

  it("opens a popover listing stage, person, time and count, from the keyboard too", () => {
    show(worked);
    const button = screen.getByRole("button", { name: "Who worked on Wool" });
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyUp(button, { key: "Enter" });

    const dialog = screen.getByRole("dialog", { name: "Who worked on Wool" });
    const rows = within(dialog)
      .getAllByRole("listitem")
      .map((row) =>
        ["stage", "count", "name", "time"].map(
          (part) => row.querySelector(`[data-part="${part}"]`)?.textContent,
        ),
      );
    expect(rows).toEqual([
      ["Picked", "3 of 3", "Ada Lovelace", "12/3/26, 3:30 PM"],
      ["Packed", "2 of 3", "Ada Lovelace", "12/3/26, 3:30 PM"],
      ["Packed", "1 of 3", "Bo Diddley", "12/3/26, 3:30 PM"],
      ["QA'd", "3 of 3", "Bo Diddley", "12/3/26, 3:30 PM"],
    ]);

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names an exceptional pick status next to the avatars", () => {
    show({ ...worked, pickStatus: "OUT_OF_STOCK", pickedQuantity: 1 });
    expect(screen.getByText("Out of stock")).toBeTruthy();
  });
});
