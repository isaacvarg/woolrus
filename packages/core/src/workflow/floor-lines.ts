import { Prisma } from "@woolrus/db";

// The floor-line rule (SPEC-kits "The floor-line rule"): which order lines the floor picks, packs
// and QAs. Every place that skips off-floor lines goes through this module; `floor-lines.test.ts`
// keeps new copies of the rule from appearing elsewhere.

/**
 * What the rule reads of a line: select `kitId: true, product: { select: { physical: true } }`.
 * `kitId` is set on a kit's sold-as line (SPEC-kits "Model").
 */
export type FloorLineInput = { kitId: string | null; product: { physical: boolean } | null };

/**
 * The line's product is physical. A line whose product row is gone (deleted in the store) counts
 * as physical, the safe default (SPEC-workflow "Schema additions"). Only the line DTOs' `physical`
 * flag reads this directly; everything that decides what the floor works uses `isFloorLine`.
 */
export function isPhysicalLine(line: FloorLineInput): boolean {
  return line.product?.physical ?? true;
}

/** A line the floor picks, packs and QAs: a physical product that isn't a kit's sold-as line. */
export function isFloorLine(line: FloorLineInput): boolean {
  return line.kitId === null && isPhysicalLine(line);
}

/** A kit's sold-as line: the store's pack line, worked through its component lines. */
export function isSoldAsLine(line: { kitId: string | null }): boolean {
  return line.kitId !== null;
}

/** `isFloorLine` for raw SQL over `order_items i LEFT JOIN products p ON p.id = i.product_id`. */
export const floorLineSql = Prisma.sql`i.kit_id IS NULL AND COALESCE(p.physical, true)`;
