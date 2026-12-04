// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { InfoTip } from "./info-tip";

// Issue #319: a hint behind an info button, opened by hover, keyboard focus and tap.

function show() {
  render(
    <div>
      <InfoTip id="tip" label="About this">
        Hint text
      </InfoTip>
      <button type="button">Elsewhere</button>
    </div>,
  );
  return {
    trigger: screen.getByRole("button", { name: "About this" }),
    tip: () => screen.queryByRole("tooltip"),
  };
}

afterEach(cleanup);

describe("InfoTip", () => {
  it("keeps the text in the page, hidden, under the given id", () => {
    show();
    const text = document.getElementById("tip");
    expect(text?.textContent).toBe("Hint text");
    expect(text?.hidden).toBe(true);
  });

  it("opens on mouse hover and closes when the pointer leaves", () => {
    const { trigger, tip } = show();
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(tip()?.textContent).toBe("Hint text");
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    expect(tip()).toBeNull();
  });

  it("opens on keyboard focus and closes on Escape or blur", async () => {
    const user = userEvent.setup();
    const { tip } = show();
    await user.tab();
    expect(tip()).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(tip()).toBeNull();
    await user.tab({ shift: true });
    await user.tab();
    expect(tip()).not.toBeNull();
    await user.tab();
    expect(tip()).toBeNull();
  });

  // Android focuses a tapped button before the click lands; iOS Safari doesn't focus it at all.
  for (const focuses of [true, false]) {
    it(`opens on tap and closes on a second tap or a tap elsewhere (${focuses ? "focusing" : "no focus"})`, () => {
      const { trigger, tip } = show();
      const tap = () => {
        fireEvent.pointerDown(trigger, { pointerType: "touch" });
        if (focuses) act(() => trigger.focus());
        fireEvent.click(trigger);
      };
      tap();
      expect(tip()).not.toBeNull();
      tap();
      expect(tip()).toBeNull();
      tap();
      expect(tip()).not.toBeNull();
      fireEvent.pointerDown(document.body, { pointerType: "touch" });
      if (focuses) act(() => trigger.blur());
      expect(tip()).toBeNull();
    });
  }
});
