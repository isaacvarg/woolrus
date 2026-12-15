import type { Db } from "@woolrus/db";
import { seedDemoOrders } from "@woolrus/db/demo";
import {
  DEMO_RETURN_ORDER,
  DEMO_RETURN_SHIPPING_CENTS,
  DEMO_RETURN_STOCK,
  DEMO_RETURN_TAX_RATE,
  demoReturnLines,
  seedDemoReturns,
} from "@woolrus/db/demo-returns";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { listReturns } from "./list";
import { makeReturnRefund, refundProposal, refundReturn } from "./refund";

// The returns dev seed (#377): a Completed order with an APPROVED, a LABEL_SENT, an INSPECTED and an
// UNANNOUNCED return. Its returns must be ones the services work on, and the inspected one must
// refund and restock in the fake store.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'return.refund'`);
});

const seededReturns = () =>
  db.returnRequest.findMany({
    where: { order: { wooOrderId: DEMO_RETURN_ORDER } },
    orderBy: { rmaNumber: "asc" },
    select: {
      id: true,
      rmaNumber: true,
      status: true,
      prepaidLabel: true,
      labels: { select: { status: true, provider: true } },
      items: { select: { quantity: true, condition: true, restock: true } },
    },
  });

describe("seedDemoReturns", () => {
  it("adds a return in each working state, once", async () => {
    expect(await seedDemoReturns(db)).toBe(4);
    expect(await seedDemoReturns(db)).toBe(0);
    const returns = await seededReturns();
    expect(returns.map((r) => [r.rmaNumber, r.status, r.prepaidLabel])).toEqual([
      ["R9901-1", "APPROVED", false],
      ["R9901-2", "LABEL_SENT", true],
      ["R9901-3", "INSPECTED", false],
      ["R9901-4", "UNANNOUNCED", false],
    ]);
    expect(returns[1]?.labels).toEqual([{ status: "ACTIVE", provider: "SHIPSTATION" }]);
    expect(returns[2]?.items).toEqual(
      expect.arrayContaining([
        { quantity: 1, condition: "UNOPENED", restock: true },
        { quantity: 1, condition: "DAMAGED", restock: false },
      ]),
    );
  });

  it("runs after the demo orders, sharing their products", async () => {
    await seedDemoOrders(db);
    expect(await seedDemoReturns(db)).toBe(4);
  });

  it("lists the returns on the admin's tabs", async () => {
    await seedDemoReturns(db);
    const admin = await createActor(db, ["ADMIN"]);
    const rmas = async (tab: "expected" | "inspect" | "refund" | "closed") =>
      (await listReturns(db, admin, { tab })).rows.map((r) => r.rmaNumber);
    expect(await rmas("expected")).toEqual(expect.arrayContaining(["R9901-1", "R9901-2"]));
    expect(await rmas("refund")).toEqual(expect.arrayContaining(["R9901-3", "R9901-4"]));
  });

  it("refunds the inspected return in the fake store, restocking its unopened unit", async () => {
    await seedDemoReturns(db);
    const admin = await createActor(db, ["ADMIN"]);
    const inspected = (await seededReturns()).find((r) => r.status === "INSPECTED");
    if (!inspected) throw new Error("no inspected return");

    // The dev stack proposes from the order's stored payload.
    const proposal = await refundProposal(db, admin, { returnId: inspected.id });
    expect(proposal.lines.map((l) => [l.condition, l.restock, l.proposedCents > 0])).toEqual(
      expect.arrayContaining([
        ["UNOPENED", true, true],
        ["DAMAGED", false, true],
      ]),
    );

    // The same order in the fake store, its products with stock.
    const store = new FakeStoreAdapter();
    const products = demoReturnLines.map((line) =>
      store.addProduct({ sku: line.sku, price: "18.00", stock_quantity: DEMO_RETURN_STOCK }),
    );
    const total = (cents: number) => (cents / 100).toFixed(2);
    const woo = store.addOrder({
      status: "completed",
      shipping_lines: [
        { id: 1, method_title: "Flat rate", total: total(DEMO_RETURN_SHIPPING_CENTS) },
      ],
      lines: demoReturnLines.map((line, i) => ({
        id: line.wooLineItemId,
        product: products[i]?.id,
        quantity: line.quantity,
        total_tax: total(line.taxCents),
        taxes: [
          { id: DEMO_RETURN_TAX_RATE, total: total(line.taxCents), subtotal: total(line.taxCents) },
        ],
      })),
    });
    await db.order.update({
      where: { wooOrderId: DEMO_RETURN_ORDER },
      data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
    });

    await refundReturn(db, admin, {
      returnId: inspected.id,
      lines: proposal.lines.map((l) => ({
        returnItemId: l.returnItemId,
        amountCents: l.proposedCents,
      })),
      reason: "Too scratchy",
      idempotencyKey: crypto.randomUUID(),
    });
    for (const row of await db.returnRefund.findMany({ where: { returnId: inspected.id } })) {
      expect(await makeReturnRefund(db, store, { refundId: row.id })).toMatchObject({
        outcome: "succeeded",
      });
    }
    const alpaca = demoReturnLines.findIndex((l) => l.sku === "WOOL-ALP-CRM");
    expect(store.stockOf(products[alpaca]?.id as number)).toBe(DEMO_RETURN_STOCK + 1);
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: inspected.id } })).status).toBe(
      "CLOSED",
    );
  });
});
