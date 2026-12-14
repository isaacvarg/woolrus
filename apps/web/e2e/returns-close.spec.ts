import { expect, type Page, test } from "@playwright/test";
import { FakeStoreAdapter, makeReturnRefund } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #374: an admin closes an inspected return without a refund, and rejects another.
// Nothing is refunded, but the restock unit goes back to stock through one 0-amount WooCommerce
// refund with restock_items. The test runs the `return.refund` job itself against a fake store, as
// returns-refund.spec.ts does, so nothing reaches a real store.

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
 * An inspected return of 2 candles, one Unopened (restock), one Damaged, on an order in a fake
 * store with the candle's stock at 10.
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
      total: "24.00",
      lines: [{ id: lineId, product: candle.id, quantity: 2 }],
    });
  let woo = order_();
  while (await db.order.findUnique({ where: { wooOrderId: woo.id } })) woo = order_();
  await db.order.update({
    where: { id: order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
  });
  await db.orderItem.update({ where: { id: orderItemId }, data: { wooLineItemId: lineId } });
  return { returnId: ret.id, store, candle, woo };
}

/** Ends the return through its button and dialog, then runs its restock job against the store. */
async function endIt(
  page: Page,
  { returnId, store, candle, woo }: Awaited<ReturnType<typeof inspectedReturn>>,
  button: string,
  dialogName: string,
  confirm: string,
  status: string,
) {
  await page.goto(`/returns/${returnId}`);
  await page.getByRole("button", { name: button, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog).toContainText("Nothing is refunded to the customer.");
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Used, outside the policy");
  await dialog.getByRole("button", { name: confirm }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(status, { exact: true })).toBeVisible();
  await expect(page.getByTestId("return-closed-reason")).toHaveText("Used, outside the policy");
  await expect(page.getByRole("button", { name: "Refund", exact: true })).toHaveCount(0);

  const rows = page.getByTestId("return-refund");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("$0.00");

  const [refund] = await db.returnRefund.findMany({ where: { returnId } });
  expect(await makeReturnRefund(db, store, { refundId: refund?.id as string })).toMatchObject({
    outcome: "succeeded",
  });
  expect(store.refundsOf(woo.id).map((r) => [r.amount, r.restock_items])).toEqual([["0.00", true]]);
  expect(store.stockOf(candle.id)).toBe(11);

  await page.reload();
  await expect(rows).toContainText("Refunded");
  await expect(page.getByText(status, { exact: true })).toBeVisible();
}

test("an admin closes an inspected return without a refund; the unopened unit is restocked", async ({
  page,
  browser,
}) => {
  const ret = await inspectedReturn();
  // A packer can neither close nor reject it.
  const packer = await (await browser.newContext()).newPage();
  try {
    await signInAs(packer, ["PACKER"]);
    for (const action of ["close", "reject"]) {
      const r = await packer.request.post(`${api}/returns/${ret.returnId}/${action}`, {
        data: { reason: "No" },
      });
      expect(r.status()).toBe(403);
    }
  } finally {
    await packer.context().close();
  }

  await signInAs(page, ["ADMIN"]);
  await endIt(
    page,
    ret,
    "Close without refund",
    "Close this return without a refund?",
    "Close without refund",
    "Closed",
  );
});

test("an admin rejects an inspected return; the unopened unit is still restocked", async ({
  page,
}) => {
  const ret = await inspectedReturn();
  await signInAs(page, ["ADMIN"]);
  await endIt(page, ret, "Reject", "Reject this return?", "Reject return", "Rejected");
});
