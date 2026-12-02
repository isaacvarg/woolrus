import type { ShipOrderResult, ShipOrdersInput, ShipOrdersResult } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { packageOwners, unitOrders } from "../combine/queries";
import { enqueue } from "../enqueue";
import { AppError } from "../errors";
import { storedResult, withIdempotency } from "../idempotency";
import { queues } from "../jobs";
import { type Actor, assertCan } from "../permissions";
import { ship } from "../workflow/service";

// Shipping Ready orders (SPEC-shipping "Ship", FR-SHIP-05, SRS §7.1 #7). The unprinted check reads
// first and writes nothing; then each order moves in its own transaction, so one failing doesn't
// stop the rest, and its woo.push job commits (or rolls back) with its status change.
// A combined order ships as one: every member completes in that transaction, each with its own
// woo.push job, and the labels checked are the lead's (SPEC-combined-orders "Shipping and Woo push").

/** Ready → Completed for each order, with a `woo.push` job per shipped order. Replays return the first answer. */
export async function shipOrders(
  db: Db,
  actor: Actor,
  input: ShipOrdersInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<ShipOrdersResult> {
  assertCan(actor, "order.ship");
  const orderIds = [...new Set(input.orderIds)];

  const replay = await db.$transaction((tx) =>
    storedResult<ShipOrdersResult>(tx, input.idempotencyKey, "shipping.shipOrders", actor),
  );
  if (replay) return replay;

  if (!input.confirmUnprinted) {
    const owners = await packageOwners(db, orderIds);
    const unprinted = await db.order.findMany({
      where: {
        id: { in: [...new Set(owners.values())] },
        packages: { some: { labels: { some: { status: "ACTIVE", printCount: 0 } } } },
      },
      select: { number: true },
      orderBy: { number: "asc" },
    });
    if (unprinted.length > 0) {
      throw new AppError("CONFLICT", "errors.shipping.unprintedLabels", undefined, {
        params: { orderNumbers: unprinted.map((o) => o.number).join(", ") },
      });
    }
  }

  const results: ShipOrderResult[] = [];
  // Members of a combined order already shipped with an earlier one on the list.
  const shipped = new Map<string, ShipOrderResult>();
  for (const orderId of orderIds) {
    const earlier = shipped.get(orderId);
    if (earlier) {
      results.push({ ...earlier, orderId, orderNumber: await numberOf(db, orderId) });
      continue;
    }
    const { result, members } = await shipOne(db, actor, orderId, now);
    results.push(result);
    if (result.ok) for (const id of members) shipped.set(id, result);
  }

  const result = { results };
  // The moves above are already committed; the key only has to hold the answer for replays.
  await db.$transaction((tx) =>
    withIdempotency(tx, input.idempotencyKey, "shipping.shipOrders", actor, async () => result),
  );
  return result;
}

async function numberOf(db: Db, orderId: string): Promise<string> {
  const row = await db.order.findUnique({ where: { id: orderId }, select: { number: true } });
  return row?.number ?? "";
}

/** Ships the order's unit; `members` are the orders it completed (the order alone, or its group). */
async function shipOne(
  db: Db,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<{ result: ShipOrderResult; members: string[] }> {
  const known = await db.order.findUnique({
    where: { id: orderId },
    select: { number: true, version: true },
  });
  if (!known) {
    return {
      result: { orderId, orderNumber: "", ok: false, messageKey: "errors.notFound", params: {} },
      members: [],
    };
  }
  try {
    const members = await db.$transaction(async (tx) => {
      const fresh = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { version: true },
      });
      await ship(tx, actor, { orderId, expectedVersion: fresh.version }, { now });
      // Read after the move: `ship` locked the unit, so its members are settled.
      const { orderIds } = await unitOrders(tx, orderId);
      await tx.order.updateMany({
        where: { id: { in: orderIds } },
        data: { wooPushStatus: "PENDING", wooPushAttempts: 0, wooPushError: null },
      });
      for (const id of orderIds) {
        await enqueue(tx, queues.wooPush, { orderId: id }, { singletonKey: id });
      }
      return orderIds;
    });
    return { result: { orderId, orderNumber: known.number, ok: true }, members };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      result: {
        orderId,
        orderNumber: known.number,
        ok: false,
        messageKey: error.messageKey,
        params: error.params ?? {},
      },
      members: [],
    };
  }
}
