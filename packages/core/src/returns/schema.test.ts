import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";

// The migration's hand-written constraints (SPEC-returns "Schema"), checked against the database.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

async function aReturn() {
  const { order, items } = await createOrder(db, { status: "COMPLETED" });
  const row = await db.returnRequest.create({
    data: { orderId: order.id, rmaNumber: `R${order.number}-1`, reason: "test" },
  });
  return { returnId: row.id, orderItemId: items[0]?.id as string };
}

describe("returns schema", () => {
  it("opens a return APPROVED by default", async () => {
    const { returnId } = await aReturn();
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: returnId } })).status).toBe(
      "APPROVED",
    );
  });

  it("never restocks a unit that wasn't received", async () => {
    const { returnId, orderItemId } = await aReturn();
    const line = { returnId, orderItemId, quantity: 1 };
    await db.returnItem.create({ data: { ...line, condition: "UNOPENED", restock: true } });
    await db.returnItem.create({ data: { ...line, condition: "NOT_RECEIVED", restock: false } });
    await expect(
      db.returnItem.create({ data: { ...line, condition: "NOT_RECEIVED", restock: true } }),
    ).rejects.toThrow(/return_items_not_received_no_restock/);
  });

  it("numbers a return's refunds 1 and 2, with amounts of 0 or more", async () => {
    const { returnId } = await aReturn();
    const refund = { returnId, restockItems: true, amountCents: 0, shippingCents: 0, lines: [] };
    await db.returnRefund.create({ data: { ...refund, seq: 1 } });
    await expect(db.returnRefund.create({ data: { ...refund, seq: 3 } })).rejects.toThrow(
      /return_refunds_seq_range/,
    );
    await expect(
      db.returnRefund.create({ data: { ...refund, seq: 2, amountCents: -1 } }),
    ).rejects.toThrow(/return_refunds_amounts_non_negative/);
  });
});
