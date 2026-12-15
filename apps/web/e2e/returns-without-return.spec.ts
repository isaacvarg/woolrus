import { expect, test } from "@playwright/test";
import { FakeStoreAdapter, makeReturnRefund, StoreError } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #375: an admin refunds an approved return without the parcel coming back. Every
// line becomes Not received and the refund is one WooCommerce call without restock; the test runs
// the `return.refund` job itself against a fake store, so nothing reaches a real store. Then the
// return is Closed and the fake store's stock hasn't moved.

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
 * An approved return of 2 candles at 12.00 + 0.99 tax each. Its order is in a fake store with the
 * candle's stock at 10, and Woolrus holds that order as sync would have stored it.
 */
async function approvedReturn() {
  const { order, rmaNumber } = await createReturn({ status: "APPROVED" });
  const ret = await db.returnRequest.findUniqueOrThrow({
    where: { rmaNumber },
    select: { id: true, items: { select: { orderItemId: true } } },
  });
  returnIds.push(ret.id);
  const orderItemId = ret.items[0]?.orderItemId as string;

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

test("an admin refunds a return without the items coming back", async ({ page, browser }) => {
  const { returnId, rmaNumber, store, candle, woo } = await approvedReturn();
  await signInAs(page, ["ADMIN"]);

  // A packer can't see the proposal or refund.
  const packer = await (await browser.newContext()).newPage();
  try {
    await signInAs(packer, ["PACKER"]);
    const proposal = await packer.request.get(
      `${api}/returns/${returnId}/refund-proposal?kind=withoutReturn`,
    );
    expect(proposal.status()).toBe(403);
  } finally {
    await packer.context().close();
  }

  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: "Refund without return" }).click();
  const dialog = page.getByRole("dialog", { name: `Refund ${rmaNumber} without return` });
  await expect(dialog.getByRole("textbox", { name: "Refund (up to $25.98)" })).toBeVisible();
  await expect(dialog.getByTestId("refund-total")).toHaveText("Total: $25.98");
  await expect(dialog).toContainText("Nothing goes back to stock.");
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Not worth return shipping");
  await dialog.getByRole("button", { name: "Refund $25.98" }).click();
  await expect(dialog).toBeHidden();

  const rows = page.getByTestId("return-refund");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("$25.98");
  await expect(rows.first()).toContainText("Sending");
  await expect(page.getByTestId("return-line")).toContainText("Not received");
  await expect(page.getByRole("button", { name: "Refund without return" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel return" })).toHaveCount(0);

  // The worker's part, against the fake store.
  const [refund] = await db.returnRefund.findMany({ where: { returnId } });
  expect(await makeReturnRefund(db, store, { refundId: refund?.id as string })).toMatchObject({
    outcome: "succeeded",
    closed: true,
  });
  expect(store.refundsOf(woo.id).map((r) => [r.amount, r.restock_items])).toEqual([
    ["25.98", false],
  ]);
  expect(store.stockOf(candle.id)).toBe(10);

  await page.reload();
  await expect(page.getByText("Closed", { exact: true })).toBeVisible();
  await expect(rows.first()).toContainText("Refunded");
});

test("a refund without return the store declines leaves Retry or Cancel", async ({ page }) => {
  const { returnId, store, candle } = await approvedReturn();
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: "Refund without return" }).click();
  const dialog = page.getByRole("dialog", { name: /without return/ });
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Not worth return shipping");
  await dialog.getByRole("button", { name: "Refund $25.98" }).click();
  await expect(dialog).toBeHidden();

  // The worker's part: the store declines it for good (say, already refunded there).
  const [refund] = await db.returnRefund.findMany({ where: { returnId } });
  store.failNext("createRefund", new StoreError("rejected", "declined", 500));
  expect(await makeReturnRefund(db, store, { refundId: refund?.id as string })).toMatchObject({
    outcome: "failed",
  });

  await page.reload();
  await expect(page.getByTestId("return-refund").first()).toContainText("Failed");
  await expect(
    page.getByText("Retry once the cause is fixed, or cancel the return."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel return" }).click();
  const cancel = page.getByRole("dialog", { name: "Cancel this return?" });
  await cancel.getByRole("textbox", { name: "Reason" }).fill("Refunded in the store by hand");
  await cancel.getByRole("button", { name: "Cancel return" }).click();
  await expect(cancel).toBeHidden();
  await expect(page.getByText("Rejected", { exact: true })).toBeVisible();
  expect(store.stockOf(candle.id)).toBe(10);
});
