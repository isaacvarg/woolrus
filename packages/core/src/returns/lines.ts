import type { ReturnLineInput } from "@woolrus/contracts";
import type { DbTx, Prisma } from "@woolrus/db";
import { AppError } from "../errors";

// SPEC-returns "Vocabulary": a line's returnable quantity is its quantity, less voided units and
// units on the order's other returns that weren't cancelled.

/**
 * A return that wasn't cancelled: anything but REJECTED before its parcel came. A return refused
 * after inspection keeps its units: they came back.
 */
export const notCancelled: Prisma.ReturnRequestWhereInput = {
  NOT: { status: "REJECTED", receivedAt: null },
};

export type LineReturns = {
  orderItemId: string;
  name: string;
  sku: string | null;
  quantity: number;
  returnedQuantity: number;
  returnableQuantity: number;
};

/**
 * The order's store lines (those with a `wooLineItemId`: kit components and inserted lines can't be
 * returned on their own), in line order, with their returned and returnable units. `exceptReturnId`
 * leaves a return's own units out, for editing it.
 */
export async function lineReturns(
  tx: DbTx,
  orderId: string,
  exceptReturnId?: string,
): Promise<LineReturns[]> {
  const [items, voided, returned] = await Promise.all([
    tx.orderItem.findMany({
      where: { orderId, wooLineItemId: { not: null } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, name: true, sku: true, quantity: true },
    }),
    tx.itemVoid.groupBy({
      by: ["orderItemId"],
      where: { orderId, undoneAt: null },
      _sum: { quantity: true },
    }),
    tx.returnItem.groupBy({
      by: ["orderItemId"],
      where: {
        return: {
          orderId,
          ...notCancelled,
          ...(exceptReturnId ? { id: { not: exceptReturnId } } : {}),
        },
      },
      _sum: { quantity: true },
    }),
  ]);
  const sum = (rows: { orderItemId: string; _sum: { quantity: number | null } }[]) =>
    new Map(rows.map((row) => [row.orderItemId, row._sum.quantity ?? 0]));
  const voids = sum(voided);
  const returns = sum(returned);
  return items.map((item) => {
    const returnedQuantity = returns.get(item.id) ?? 0;
    return {
      orderItemId: item.id,
      name: item.name,
      sku: item.sku,
      quantity: item.quantity,
      returnedQuantity,
      returnableQuantity: Math.max(item.quantity - (voids.get(item.id) ?? 0) - returnedQuantity, 0),
    };
  });
}

/**
 * Each line is a store line of the order, named once, for 1 to its returnable quantity. Call under
 * the order lock, so two returns can't both take a line's last units.
 */
export async function assertReturnableLines(
  tx: DbTx,
  orderId: string,
  lines: readonly ReturnLineInput[],
  exceptReturnId?: string,
): Promise<void> {
  const ids = lines.map((line) => line.orderItemId);
  if (new Set(ids).size !== ids.length) {
    throw new AppError("BAD_REQUEST", "errors.returns.duplicateLine");
  }
  const byId = new Map(
    (await lineReturns(tx, orderId, exceptReturnId)).map((line) => [line.orderItemId, line]),
  );
  for (const line of lines) {
    const known = byId.get(line.orderItemId);
    if (!known) throw new AppError("BAD_REQUEST", "errors.returns.notReturnable");
    if (line.quantity > known.returnableQuantity) {
      throw new AppError("BAD_REQUEST", "errors.returns.quantity", undefined, {
        params: { max: known.returnableQuantity, line: known.name },
      });
    }
  }
}
