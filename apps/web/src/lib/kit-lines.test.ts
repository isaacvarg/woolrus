import { describe, expect, it } from "vitest";
import { isSoldAs, nestKitLines, sectionLines } from "./kit-lines";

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

describe("sectionLines", () => {
  const autumn = { ruleId: "r1", ruleName: "Autumn samples" };
  const flyer = { ruleId: "r2", ruleName: "Welcome flyer" };
  const at = (id: string, soldAsId: string | null, insert: typeof autumn | null) => ({
    id,
    soldAsId,
    insert,
  });

  it("puts bought lines first, then each rule's inserts with a kit's components nested", () => {
    const lines = [
      at("pack", null, autumn),
      at("soap", null, null),
      at("flyer", null, flyer),
      at("cinnamon", "pack", null),
      at("pumpkin", "pack", null),
    ];
    expect(
      sectionLines(lines).map((s) => [
        s.insert?.ruleName ?? null,
        s.rows.map((r) => [r.line.id, r.component]),
      ]),
    ).toEqual([
      [null, [["soap", false]]],
      [
        "Autumn samples",
        [
          ["pack", false],
          ["cinnamon", true],
          ["pumpkin", true],
        ],
      ],
      ["Welcome flyer", [["flyer", false]]],
    ]);
  });

  it("has only the bought section on an order with no inserts", () => {
    expect(sectionLines([at("soap", null, null)])).toEqual([
      { insert: null, rows: [{ line: at("soap", null, null), component: false }] },
    ]);
  });
});
