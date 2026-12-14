import { expect, test } from "@playwright/test";
import { FakeStoreAdapter, makeReturnRefund, StoreError } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #373: the gateway declines a refund. The call shows Failed with the reason on the
// return, the return stays under Ready to refund, and an admin's **Retry** sends it again; the
// test runs the `return.refund` job itself against a fake store, so nothing reaches a real store.

const db = createDb();
const api = "/api/v1";
const returnIds: string[] = [];

test.afterAll(async () => {
  const refunds = await db.returnRefund.findMany({
    where: { returnId: { in: returnIds } },
    select: { id: true },
  });
  for (const { id } of refunds) {
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = 'return.refund' AND data->>'refundId' = ${id}`;
  }
  await db.returnRefund.deleteMany({ where: { returnId: { in: returnIds } } });
  await deleteCreatedOrders();
});

/** An inspected return of 1 Unopened candle at 12.00, its order in a fake store. */
async function inspectedReturn() {
  const { order, rmaNumber } = await createReturn({ status: "INSPECTED" });
  const ret = await db.returnRequest.findUniqueOrThrow({
    where: { rmaNumber },
    select: { id: true, items: { select: { id: true, orderItemId: true } } },
  });
  returnIds.push(ret.id);
  const item = ret.items[0] as { id: string; orderItemId: string };
  await db.returnItem.update({
    where: { id: item.id },
    data: { quantity: 1, condition: "UNOPENED", restock: true },
  });

  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "12.00", stock_quantity: 10 });
  // Both projects run at once and the fake store counts from the same number: skip to unused ids.
  for (let skip = Math.floor(Math.random() * 5000); skip > 0; skip--) store.addOrder();
  const lineId = 2_000_000_000 - Math.floor(Math.random() * 100_000_000);
  const order_ = () =>
    store.addOrder({
      status: "completed",
      total: "12.00",
      lines: [{ id: lineId, product: candle.id, quantity: 1 }],
    });
  let woo = order_();
  while (await db.order.findUnique({ where: { wooOrderId: woo.id } })) woo = order_();
  await db.order.update({
    where: { id: order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
  });
  await db.orderItem.update({ where: { id: item.orderItemId }, data: { wooLineItemId: lineId } });
  return { returnId: ret.id, returnItemId: item.id, rmaNumber, store, candle, woo };
}

test("a declined refund shows Failed, and Retry sends it again", async ({ page, browser }) => {
  const { returnId, returnItemId, rmaNumber, store, candle, woo } = await inspectedReturn();
  await signInAs(page, ["ADMIN"]);
  const sent = await page.request.post(`${api}/returns/${returnId}/refund`, {
    data: {
      lines: [{ returnItemId, amountCents: 1200 }],
      shippingCents: 0,
      reason: "Wrong scent",
      idempotencyKey: crypto.randomUUID(),
    },
  });
  expect(sent.status()).toBe(200);
  const [refund] = await db.returnRefund.findMany({ where: { returnId } });
  const refundId = refund?.id as string;

  // The gateway declines it.
  store.failNext("createRefund", new StoreError("rejected", "declined", 500));
  expect(await makeReturnRefund(db, store, { refundId })).toMatchObject({ outcome: "failed" });

  await page.goto(`/returns/${returnId}`);
  const row = page.getByTestId("return-refund");
  await expect(row).toContainText("Failed");
  await expect(row).toContainText("WooCommerce refused the refund");

  // It waits under Ready to refund.
  await page.goto("/returns?tab=refund");
  await expect(page.getByRole("link", { name: rmaNumber })).toBeVisible();

  // A packer can't retry it.
  const packer = await (await browser.newContext()).newPage();
  try {
    await signInAs(packer, ["PACKER"]);
    const refused = await packer.request.post(
      `${api}/returns/${returnId}/refunds/${refundId}/retry`,
    );
    expect(refused.status()).toBe(403);
  } finally {
    await packer.context().close();
  }

  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: "Retry WooCommerce refund 1" }).click();
  await expect(row).toContainText("Sending");
  await expect(page.getByRole("button", { name: "Retry WooCommerce refund 1" })).toHaveCount(0);

  expect(await makeReturnRefund(db, store, { refundId })).toMatchObject({
    outcome: "succeeded",
    closed: true,
  });
  expect(store.refundsOf(woo.id)).toHaveLength(1);
  expect(store.stockOf(candle.id)).toBe(11);
  await page.reload();
  await expect(page.getByText("Closed", { exact: true })).toBeVisible();
  await expect(row).toContainText("Refunded");
});
