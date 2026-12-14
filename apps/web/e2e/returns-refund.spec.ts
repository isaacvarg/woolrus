import { expect, test } from "@playwright/test";
import { FakeStoreAdapter, makeReturnRefund } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #372: an admin refunds an inspected return with a lower amount for the damaged
// unit. The refund is sent as two WooCommerce calls (the restock line with restock_items, the
// other without); the test runs the `return.refund` jobs itself against a fake store, as the
// shipping specs run `woo.push`, so nothing reaches a real store. Then the return is Closed and the
// fake store's stock is up by the one unopened unit.

const db = createDb();
const api = "/api/v1";
const returnIds: string[] = [];

test.afterAll(async () => {
  // Refund rows hold their return (Restrict); the order's cleanup takes the rest.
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

/**
 * An inspected return of 2 candles at 12.00 + 0.99 tax each: one Unopened (restock), one Damaged.
 * Its order is in a fake store with the candle's stock at 10, and Woolrus holds that order as sync
 * would have stored it.
 */
async function inspectedReturn() {
  const { order, rmaNumber } = await createReturn({ status: "INSPECTED" });
  const ret = await db.returnRequest.findUniqueOrThrow({
    where: { rmaNumber },
    select: { id: true, items: { select: { orderItemId: true } } },
  });
  returnIds.push(ret.id);
  const orderItemId = ret.items[0]?.orderItemId as string;
  await db.returnItem.deleteMany({ where: { returnId: ret.id } });
  await db.returnItem.createMany({
    data: [
      { returnId: ret.id, orderItemId, quantity: 1, condition: "UNOPENED", restock: true },
      { returnId: ret.id, orderItemId, quantity: 1, condition: "DAMAGED", restock: false },
    ],
  });

  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "12.00", stock_quantity: 10 });
  // Both projects run at once and the fake store counts from the same number: skip to unused ids.
  for (let skip = Math.floor(Math.random() * 5000); skip > 0; skip--) store.addOrder();
  const lineId = 2_000_000_000 - Math.floor(Math.random() * 100_000_000);
  const order_ = () =>
    store.addOrder({
      status: "completed",
      total: "30.98",
      lines: [
        {
          id: lineId,
          product: candle.id,
          quantity: 2,
          total_tax: "1.98",
          taxes: [{ id: 1, total: "1.98", subtotal: "1.98" }],
        },
      ],
    });
  let woo = order_();
  while (await db.order.findUnique({ where: { wooOrderId: woo.id } })) woo = order_();
  await db.order.update({
    where: { id: order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
  });
  await db.orderItem.update({ where: { id: orderItemId }, data: { wooLineItemId: lineId } });
  return { returnId: ret.id, rmaNumber, store, candle, woo };
}

test("an admin refunds an inspected return, restocking the unopened unit", async ({
  page,
  browser,
}) => {
  const { returnId, rmaNumber, store, candle, woo } = await inspectedReturn();
  await signInAs(page, ["ADMIN"]);

  // A packer can't see the proposal or refund.
  const packer = await (await browser.newContext()).newPage();
  try {
    await signInAs(packer, ["PACKER"]);
    const proposal = await packer.request.get(`${api}/returns/${returnId}/refund-proposal`);
    expect(proposal.status()).toBe(403);
  } finally {
    await packer.context().close();
  }

  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: "Refund", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Refund ${rmaNumber}` });
  const amounts = dialog.getByRole("textbox", { name: "Refund (up to $12.99)" });
  await expect(amounts).toHaveCount(2);
  await expect(dialog.getByTestId("refund-total")).toHaveText("Total: $25.98");
  await expect(dialog).toContainText("Back to stock in WooCommerce: Candle.");

  // A restocking fee on the damaged unit.
  await amounts.nth(1).fill("10");
  await amounts.nth(1).blur();
  await expect(dialog.getByTestId("refund-total")).toHaveText("Total: $22.99");
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Wrong scent, one damaged");
  await dialog.getByRole("button", { name: "Refund $22.99" }).click();
  await expect(dialog).toBeHidden();

  const rows = page.getByTestId("return-refund");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("$12.99");
  await expect(rows.nth(0)).toContainText("Sending");
  await expect(rows.nth(1)).toContainText("$10.00");
  await expect(page.getByRole("button", { name: "Refund", exact: true })).toHaveCount(0);

  // The worker's part, against the fake store.
  const refunds = await db.returnRefund.findMany({ where: { returnId }, orderBy: { seq: "asc" } });
  for (const refund of refunds) {
    expect(await makeReturnRefund(db, store, { refundId: refund.id })).toMatchObject({
      outcome: "succeeded",
    });
  }
  expect(
    store.refundsOf(woo.id).map((r) => [r.amount, r.restock_items, r.refunded_payment]),
  ).toEqual([
    ["12.99", true, true],
    ["10.00", false, true],
  ]);
  expect(store.stockOf(candle.id)).toBe(11);

  await page.reload();
  await expect(page.getByText("Closed", { exact: true })).toBeVisible();
  await expect(rows.nth(0)).toContainText("Refunded");
  await expect(rows.nth(1)).toContainText("Refunded");
});
