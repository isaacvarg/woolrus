// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Avatar, avatarColour, initialsOf } from "./avatar";

afterEach(cleanup);

const ada = { id: "0193c0de-0000-7000-8000-000000000001", name: "Ada Lovelace" };

describe("Avatar", () => {
  it("shows initials on the user's colour when there's no picture, named for screen readers", () => {
    render(<Avatar user={{ ...ada, avatarUrl: null }} />);
    const avatar = screen.getByRole("img", { name: "Ada Lovelace" });
    expect(avatar.textContent).toBe("AL");
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.style.backgroundColor).not.toBe("");
  });

  it("shows the picture with the same accessible name, and falls back to initials if it fails", () => {
    render(<Avatar user={{ ...ada, avatarUrl: "/api/users/u/avatar/f" }} size="lg" />);
    const avatar = screen.getByRole("img", { name: "Ada Lovelace" });
    const img = avatar.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/users/u/avatar/f");
    expect(img?.getAttribute("alt")).toBe("");

    fireEvent.error(img as HTMLImageElement);
    expect(screen.getByRole("img", { name: "Ada Lovelace" }).textContent).toBe("AL");
  });
});

describe("initials", () => {
  it("takes the first and last words' initials", () => {
    expect(initialsOf("Ada Lovelace")).toBe("AL");
    expect(initialsOf("  maría   josé  garcía ")).toBe("MG");
    expect(initialsOf("Cher")).toBe("C");
    expect(initialsOf("   ")).toBe("?");
  });

  it("gives a user id the same colour every time, spread over the palette", () => {
    expect(avatarColour(ada.id)).toBe(avatarColour(ada.id));
    const ids = Array.from(
      { length: 40 },
      (_, i) => `0193c0de-0000-7000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(new Set(ids.map(avatarColour)).size).toBeGreaterThan(4);
  });
});
