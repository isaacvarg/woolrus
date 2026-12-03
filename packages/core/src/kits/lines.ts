import type { KitOutOfDate, OrderLineKit } from "@woolrus/contracts";
import type { DbTx, KitResolution, Prisma } from "@woolrus/db";
import { AppError } from "../errors";

// A line's place in a kit, as the order and combined order pages show it (SPEC-kits "UI").

/** Include with an order line to read `kitLineFields`. */
export const kitLineInclude = {
  kit: { select: { id: true, name: true, version: true, archivedAt: true } },
} satisfies Prisma.OrderItemInclude;

type SourceRef = { productId: string | null; variationId: string | null };

type KitLineRow = SourceRef & {
  wooLineItemId: number | null;
  soldAsId: string | null;
  kitId: string | null;
  kitVersion: number | null;
  kitResolution: KitResolution | null;
  kit: { id: string; name: string; version: number; archivedAt: Date | null } | null;
};

/** The active kit a store line's source matches now, as resolution picks it: variation first. */
export type KitMatcher = (line: SourceRef) => string | null;

/** One read of the active kits on `lines`' sources, for `kitLineFields`. */
export async function activeKitMatcher(
  db: DbTx,
  lines: readonly (SourceRef & { wooLineItemId: number | null })[],
): Promise<KitMatcher> {
  const store = lines.filter((l) => l.wooLineItemId !== null);
  const variationIds = store.flatMap((l) => l.variationId ?? []);
  const productIds = store.flatMap((l) => l.productId ?? []);
  const kits =
    store.length === 0
      ? []
      : await db.kit.findMany({
          where: {
            archivedAt: null,
            OR: [
              { sourceVariationId: { in: variationIds } },
              { sourceProductId: { in: productIds } },
            ],
          },
          select: { id: true, sourceProductId: true, sourceVariationId: true },
        });
  const byVariation = new Map(
    kits.flatMap((k) => (k.sourceVariationId ? [[k.sourceVariationId, k.id]] : [])),
  );
  const byProduct = new Map(
    kits.flatMap((k) => (k.sourceProductId ? [[k.sourceProductId, k.id]] : [])),
  );
  return (line) =>
    (line.variationId && byVariation.get(line.variationId)) ||
    (line.productId && byProduct.get(line.productId)) ||
    null;
}

/**
 * Why the line differs from what its kits say now (SPEC-kits "Which lines can change"). A
 * component line never is; a `MANUAL` line keeps the kit an Admin chose, so only that kit's own
 * changes count.
 */
export function kitOutOfDate(line: KitLineRow, current: KitMatcher): KitOutOfDate | null {
  if (line.wooLineItemId === null) return null;
  if (line.kitResolution !== "MANUAL") {
    const now = current(line);
    if (now !== line.kitId) {
      if (now) return "newKit";
      return line.kit?.archivedAt ? "archived" : "noKit";
    }
  }
  if (!line.kit) return null;
  if (line.kit.archivedAt) return "archived";
  return line.kitVersion !== line.kit.version ? "newVersion" : null;
}

/** The line DTO's `soldAsId`, `kit`, `resolution` and `kitOutOfDate`. */
export function kitLineFields(
  line: KitLineRow,
  current: KitMatcher,
): {
  soldAsId: string | null;
  kit: OrderLineKit | null;
  resolution: KitResolution | null;
  kitOutOfDate: KitOutOfDate | null;
} {
  const outOfDate = kitOutOfDate(line, current);
  return {
    soldAsId: line.soldAsId,
    kit: line.kit && {
      id: line.kit.id,
      name: line.kit.name,
      version: line.kitVersion ?? line.kit.version,
      outOfDate: outOfDate !== null,
    },
    resolution: line.kitResolution,
    kitOutOfDate: outOfDate,
  };
}

/**
 * Refuses a kit's sold-as line as the target of a void, note or quality issue: the floor works its
 * components, so that's where these go (SPEC-kits "Model").
 */
export function assertNotSoldAsLine(line: { kitId: string | null }): void {
  if (line.kitId !== null) throw new AppError("CONFLICT", "errors.kits.soldAsLine");
}
