import { Prisma } from "@woolrus/db";

// The floor-line rule (SPEC-kits "The floor-line rule"): which order lines the floor picks, packs
// and QAs. Every place that skips off-floor lines goes through this module; `floor-lines.test.ts`
// keeps new copies of the rule from appearing elsewhere.

/** What the rule reads of a line: select `product: { select: { physical: true } }`. */
export type FloorLineInput = { product: { physical: boolean } | null };

/**
 * The line's product is physical. A line whose product row is gone (deleted in the store) counts
 * as physical, the safe default (SPEC-workflow "Schema additions"). Only the line DTOs' `physical`
 * flag reads this directly; everything that decides what the floor works uses `isFloorLine`.
 */
export function isPhysicalLine(line: FloorLineInput): boolean {
  return line.product?.physical ?? true;
}

/** A line the floor picks, packs and QAs: a physical product. */
export function isFloorLine(line: FloorLineInput): boolean {
  return isPhysicalLine(line);
}

/** `isFloorLine` for raw SQL over `order_items i LEFT JOIN products p ON p.id = i.product_id`. */
export const floorLineSql = Prisma.sql`COALESCE(p.physical, true)`;
