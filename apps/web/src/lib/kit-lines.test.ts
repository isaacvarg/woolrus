import { describe, expect, it } from "vitest";
import { isSoldAs, nestKitLines } from "./kit-lines";

const line = (id: string, soldAsId: string | null = null) => ({ id, soldAsId });

describe("nestKitLines", () => {
  it("puts each pack's components right under it, other lines as they come", () => {
    const lines = [line("pack"), line("soap"), line("gallon", "pack"), line("lid", "pack")];
    expect(nestKitLines(lines).map(({ line, component }) => [line.id, component])).toEqual([
      ["pack", false],
      ["gallon", true],
      ["lid", true],
      ["soap", false],
    ]);
  });

  it("keeps a component whose pack isn't listed", () => {
    expect(nestKitLines([line("gallon", "elsewhere")])).toEqual([
      { line: line("gallon", "elsewhere"), component: true },
    ]);
  });
});

describe("isSoldAs", () => {
  it("is a line with a kit", () => {
    expect(isSoldAs({ kit: { id: "k" } })).toBe(true);
    expect(isSoldAs({ kit: null })).toBe(false);
  });
});
