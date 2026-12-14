import { createDb, type ReturnStatus } from "@woolrus/db";
import { createOrder } from "./orders";

const db = createDb();

/**
 * A return on a Completed order of its own, written straight to the database in `status`; it goes
 * with the order in `deleteCreatedOrders`. Working tabs list the oldest first, so `createdAt`
 * defaults to long ago to keep the test's rows on the first page whatever else the dev stack holds.
 */
export async function createReturn({
  status,
  prepaidLabel = false,
  createdAt = new Date("2001-01-01T00:00:00Z"),
  closedAt = null,
  ownProduct = false,
}: {
  status: ReturnStatus;
  prepaidLabel?: boolean;
  createdAt?: Date;
  closedAt?: Date | null;
  /** Gives the line a product of its own (deleted with the order), e.g. to make it need a lot. */
  ownProduct?: boolean;
}) {
  const order = await createOrder({
    status: "COMPLETED",
    quantity: 2,
    lineName: "Candle",
    ownProduct,
  });
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  const rmaNumber = `R${order.number}-1`;
  await db.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber,
      status,
      reason: "Wrong scent",
      prepaidLabel,
      prepaidReason: prepaidLabel ? "Our error" : null,
      createdAt,
      closedAt,
      items: { create: [{ orderItemId: item.id, quantity: 2 }] },
    },
  });
  return { order, rmaNumber };
}
