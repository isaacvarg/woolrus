import type { OrderLineKit } from "@woolrus/contracts";
import type { KitResolution, Prisma } from "@woolrus/db";
import { AppError } from "../errors";

// A line's place in a kit, as the order and combined order pages show it (SPEC-kits "UI").

/** Include with an order line to read `kitLineFields`. */
export const kitLineInclude = {
  kit: { select: { id: true, name: true, version: true, archivedAt: true } },
} satisfies Prisma.OrderItemInclude;

type KitLineRow = {
  soldAsId: string | null;
  kitVersion: number | null;
  kitResolution: KitResolution | null;
  kit: { id: string; name: string; version: number; archivedAt: Date | null } | null;
};

/** The line DTO's `soldAsId`, `kit` and `resolution`. */
export function kitLineFields(line: KitLineRow): {
  soldAsId: string | null;
  kit: OrderLineKit | null;
  resolution: KitResolution | null;
} {
  return {
    soldAsId: line.soldAsId,
    kit: line.kit && {
      id: line.kit.id,
      name: line.kit.name,
      version: line.kitVersion ?? line.kit.version,
      outOfDate: line.kit.archivedAt !== null || line.kitVersion !== line.kit.version,
    },
    resolution: line.kitResolution,
  };
}

/**
 * Refuses a kit's sold-as line as the target of a void, note or quality issue: the floor works its
 * components, so that's where these go (SPEC-kits "Model").
 */
export function assertNotSoldAsLine(line: { kitId: string | null }): void {
  if (line.kitId !== null) throw new AppError("CONFLICT", "errors.kits.soldAsLine");
}
