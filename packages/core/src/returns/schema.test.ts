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
    const refund = {
      returnId,
      restockItems: true,
      amountCents: 0,
      shippingCents: 0,
      reason: "Restock only",
      lines: [],
    };
    await db.returnRefund.create({ data: { ...refund, seq: 1 } });
    await expect(db.returnRefund.create({ data: { ...refund, seq: 3 } })).rejects.toThrow(
      /return_refunds_seq_range/,
    );
    await expect(
      db.returnRefund.create({ data: { ...refund, seq: 2, amountCents: -1 } }),
    ).rejects.toThrow(/return_refunds_amounts_non_negative/);
  });

  describe("a RETURN rate fetch (migration 20261214130000_return_rate_fetches)", () => {
    const fetch = (orderId: string, packageId: string | null = null) =>
      db.rateFetch.create({
        data: {
          source: "RETURN",
          trigger: "REFRESH",
          orderId,
          packageId,
          destCountry: "US",
          residential: false,
          international: false,
          lengthIn: 10,
          widthIn: 8,
          heightIn: 4,
          weightOz: 20,
          providerErrors: [],
          fake: true,
        },
      });

    it("inserts for the return's order, and outlives the order with its id cleared", async () => {
      const { order } = await createOrder(db, { status: "COMPLETED" });
      const row = await fetch(order.id);
      // The order's history goes with it (SetNull), as an ORDER fetch's does.
      await db.order.delete({ where: { id: order.id } });
      expect((await db.rateFetch.findUniqueOrThrow({ where: { id: row.id } })).orderId).toBeNull();
    });

    it("refuses a package", async () => {
      const { order, packages } = await createOrder(db, {
        status: "COMPLETED",
        packages: [{}],
      });
      await expect(fetch(order.id, packages[0]?.id)).rejects.toThrow(/rate_fetches_source_ids/);
    });
  });
});
