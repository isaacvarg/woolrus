import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { floorLineSql, isFloorLine, isPhysicalLine } from "./floor-lines";

describe("isFloorLine", () => {
  it("is true for a line whose product is physical", () => {
    expect(isFloorLine({ kitId: null, product: { physical: true } })).toBe(true);
  });

  it("is false for a line whose product isn't physical (Rush Order)", () => {
    expect(isFloorLine({ kitId: null, product: { physical: false } })).toBe(false);
  });

  it("counts a line whose product row is gone as a floor line", () => {
    expect(isFloorLine({ kitId: null, product: null })).toBe(true);
  });

  it("is false for a kit's sold-as line, whatever its product (SPEC-kits)", () => {
    expect(isFloorLine({ kitId: "kit", product: { physical: true } })).toBe(false);
    expect(isFloorLine({ kitId: "kit", product: null })).toBe(false);
  });
});

describe("isPhysicalLine", () => {
  it("reads the product's flag, a missing product counting as physical", () => {
    expect(isPhysicalLine({ kitId: null, product: { physical: false } })).toBe(false);
    expect(isPhysicalLine({ kitId: "kit", product: null })).toBe(true);
  });
});

describe("floorLineSql", () => {
  it("is the same rule over order_items i LEFT JOIN products p", () => {
    expect(floorLineSql.sql).toBe("i.kit_id IS NULL AND COALESCE(p.physical, true)");
    expect(floorLineSql.values).toEqual([]);
  });
});

// The guard: the rule lives here only, so the kits ticket changes it in one place.
const ROOTS = ["packages/core/src", "packages/contracts/src", "apps/web/src"];
const COPIES = [
  /physical\s*\?\?\s*true/,
  /physical\s*!==?\s*false/,
  // A Prisma filter on a line's product, as in `items: { some: { product: { physical: true } } }`.
  /product\s*:\s*\{\s*physical\s*:\s*true\s*\}/,
  /COALESCE\(\s*\w+\.physical\s*,\s*true\s*\)/i,
];
const repo = join(import.meta.dirname, "../../../..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("the floor-line rule has one home", () => {
  it("isn't copied anywhere else in core, contracts or web", () => {
    const copies = ROOTS.flatMap((root) => sources(join(repo, root)))
      .filter((path) => !path.endsWith(join("workflow", "floor-lines.ts")))
      .filter((path) => {
        const text = readFileSync(path, "utf8");
        return COPIES.some((pattern) => pattern.test(text));
      })
      .map((path) => relative(repo, path));
    expect(copies).toEqual([]);
  });
});
