import { type Browser, devices, expect, type Page, test } from "@playwright/test";
import { FakeStoreAdapter, makeReturnRefund } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { ensureShipFrom } from "./support/rates";
import { enableShipStation } from "./support/returns";
import { withSettingsLock } from "./support/settings-lock";

// SPEC-returns success criterion 13, the whole flow: an admin starts a return from a
// customer-reported issue with a prepaid label and downloads it; a packer on the tablet receives it
// by RMA number with one Unopened and one Damaged unit and a photo; the admin refunds a lowered
// amount and the return closes with one unit restocked. A second parcel arrives without an RMA, is
// received unannounced and rejected. Fake ShipStation (SHIPPING_PROVIDERS=fake) and a fake store:
// the test runs the `return.refund` jobs itself, as returns-refund.spec.ts does.

const db = createDb();
const api = "/api/v1";
const returnIds: string[] = [];
const boxIds: string[] = [];

test.afterAll(async () => {
  // Return labels and refund rows hold their return (Restrict); the order's cleanup takes the rest.
  const refunds = await db.returnRefund.findMany({
    where: { returnId: { in: returnIds } },
    select: { id: true },
  });
  for (const { id } of refunds) {
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = 'return.refund' AND data->>'refundId' = ${id}`;
  }
  await db.returnRefund.deleteMany({ where: { returnId: { in: returnIds } } });
  await db.shippingLabel.deleteMany({ where: { returnId: { in: returnIds } } });
  await deleteCreatedOrders();
  await db.box.updateMany({ where: { id: { in: boxIds } }, data: { archivedAt: new Date() } });
});

// A small PNG (32×24): a real image, so the server's checks and resize run.
const PHOTO = {
  name: "dent.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAMElEQVRIiWM4Y2xMU8QwaoHxaBAZj6aiM6MZzXi0qDgzWpoaj1Y4Z0arTOPB3aoAANDIli6iRyQsAAAAAElFTkSuQmCC",
    "base64",
  ),
};

/**
 * A Completed order of 2 candles (12.00 + 0.99 tax each) and a diffuser, shipped in one 20 oz box,
 * with a customer-reported Wrong item issue on the candles. The order is in a fake store with the
 * candle's stock at 10, and Woolrus holds it as sync would have stored it.
 */
async function shippedOrder() {
  const customerName = `Returns ${crypto.randomUUID().slice(0, 8)}`;
  const order = await createOrder({
    status: "COMPLETED",
    customerName,
    quantity: 2,
    lineName: "Candle",
    extraLines: ["Diffuser"],
  });
  const items = await db.orderItem.findMany({
    where: { orderId: order.id },
    orderBy: { name: "asc" },
    select: { id: true, name: true, wooLineItemId: true },
  });
  const [candleItem, diffuserItem] = ["Candle", "Diffuser"].map(
    (name) => items.find((i) => i.name === name) as (typeof items)[number],
  ) as [(typeof items)[number], (typeof items)[number]];

  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "12.00", stock_quantity: 10 });
  const diffuser = store.addProduct({ name: "Diffuser", price: "5.00", stock_quantity: 3 });
  // Both projects run at once and the fake store counts from the same number: skip to unused ids.
  for (let skip = Math.floor(Math.random() * 5000); skip > 0; skip--) store.addOrder();
  const order_ = () =>
    store.addOrder({
      status: "completed",
      total: "35.98",
      lines: [
        {
          id: candleItem.wooLineItemId as number,
          product: candle.id,
          quantity: 2,
          total_tax: "1.98",
          taxes: [{ id: 1, total: "1.98", subtotal: "1.98" }],
        },
        { id: diffuserItem.wooLineItemId as number, product: diffuser.id, quantity: 1 },
      ],
    });
  let woo = order_();
  while (await db.order.findUnique({ where: { wooOrderId: woo.id } })) woo = order_();
  await db.order.update({
    where: { id: order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never, completedAt: new Date() },
  });

  const box = await db.box.create({
    data: { name: `E2E return box ${crypto.randomUUID()}`, lengthIn: 10, widthIn: 8, heightIn: 4 },
  });
  boxIds.push(box.id);
  await db.package.create({
    data: { orderId: order.id, number: 1, kind: "BOX", boxId: box.id, weightOz: 20 },
  });
  await db.qualityIssue.create({
    data: {
      orderId: order.id,
      orderItemId: candleItem.id,
      type: "WRONG_ITEM",
      severity: "MAJOR",
      description: "Got lavender, ordered cedar",
      discoveredStage: "CUSTOMER",
      customerReported: true,
    },
  });
  return { order, customerName, store, candle, woo };
}

/** The floor's tablet, whichever project runs the test. */
async function tabletPacker(browser: Browser) {
  const { defaultBrowserType: _, ...tablet } = devices["Galaxy Tab S9"];
  const packer = await (await browser.newContext(tablet)).newPage();
  await signInAs(packer, ["PACKER"]);
  return packer;
}

/** Scans or types what's on the parcel into Returns → Receive. */
async function findParcel(page: Page, query: string) {
  await page.goto("/returns");
  await page.getByRole("button", { name: "Receive" }).click();
  const dialog = page.getByRole("dialog", { name: "Receive a parcel" });
  await dialog.getByRole("textbox", { name: "RMA number" }).fill(query);
  await dialog.getByRole("button", { name: "Find" }).click();
  return dialog;
}

test("a return from a customer's issue to the refund, and an unannounced parcel rejected", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const { order, customerName, store, candle, woo } = await shippedOrder();
  const rmaNumber = `R${order.number}-1`;
  await signInAs(page, ["ADMIN"]);

  // 1. The admin starts the return from the customer's Wrong item issue: we pay return shipping.
  await page.goto(`/orders/${order.id}?tab=issues`);
  const card = page.locator("li").filter({ has: page.getByTestId("issue-card") });
  await card.getByRole("button", { name: "Start return" }).click();
  const start = page.getByRole("dialog", { name: "Start a return" });
  await expect(start.getByRole("textbox", { name: "Candle" })).toHaveValue("2");
  await expect(start.getByRole("checkbox", { name: "We pay return shipping" })).toBeChecked();
  await start.getByRole("button", { name: "Start return" }).click();
  await expect(start.getByTestId("rma-number")).toHaveText(rmaNumber);
  await start.getByRole("button", { name: "Done" }).click();
  const ret = await db.returnRequest.findUniqueOrThrow({ where: { rmaNumber } });
  returnIds.push(ret.id);

  // 2. It buys the prepaid return label from the fake ShipStation and downloads it.
  await withSettingsLock(async () => {
    try {
      await ensureShipFrom();
      await enableShipStation(page);
      await page.goto(`/returns/${ret.id}`);
      const section = page.getByTestId("return-label");
      await expect(section.getByRole("textbox", { name: "Weight (oz)" })).toHaveValue("20");
      await section.getByRole("button", { name: "Get rates" }).click();
      await expect(section.getByRole("radio", { name: /Demo Ground/ })).toBeChecked();
      await section.getByRole("button", { name: "Buy label" }).click();
      const row = section.getByTestId("return-label-row");
      await expect(row).toContainText("Active");
      await expect(row).toContainText(`label carries the RMA number ${rmaNumber}`);
      await expect(page.getByTestId("return-status")).toHaveText("Label sent");

      const href = await row.getByRole("link", { name: "Download PDF" }).getAttribute("href");
      const pdf = await page.request.get(href ?? "");
      expect(pdf.status()).toBe(200);
      expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
    } finally {
      await page.request.delete(`${api}/shipping/providers/SHIPSTATION/credentials`);
    }
  });

  // 3. The parcel arrives. On the tablet a packer receives it by the RMA number written on it.
  const packer = await tabletPacker(browser);
  try {
    await findParcel(packer, rmaNumber);
    await expect(packer).toHaveURL(new RegExp(`/returns/${ret.id}/receive$`));
    const rows = packer.getByTestId("receive-row");
    await rows.first().getByRole("button", { name: "Split off one unit" }).click();
    await expect(rows).toHaveCount(2);
    await rows.nth(0).getByRole("radio", { name: "Unopened" }).click();
    await expect(rows.nth(0).getByRole("switch", { name: "Back to stock" })).toBeChecked();
    await rows.nth(1).getByRole("radio", { name: "Damaged" }).click();
    await expect(rows.nth(1).getByRole("switch", { name: "Back to stock" })).not.toBeChecked();

    const notes = packer.getByRole("region", { name: "Notes and photos" });
    await notes.getByRole("textbox", { name: "Note" }).fill("Cracked jar");
    const chooser = packer.waitForEvent("filechooser");
    await notes.getByRole("button", { name: "Choose photos" }).click();
    await (await chooser).setFiles([PHOTO]);
    await notes.getByRole("button", { name: "Add note" }).click();
    await expect(notes.getByTestId("note").getByRole("list", { name: "Photos" })).toBeVisible();

    await packer.getByRole("button", { name: "Done" }).click();
    await expect(packer).toHaveURL(new RegExp(`/returns/${ret.id}$`));
    await expect(packer.getByTestId("return-status")).toHaveText("Inspected");
  } finally {
    await packer.context().close();
  }

  // 4. The admin refunds it, less a fee on the damaged unit.
  await page.goto(`/returns/${ret.id}`);
  await expect(page.getByTestId("return-status")).toHaveText("Inspected");
  await expect(
    page.getByRole("region", { name: "Notes and photos" }).getByTestId("note"),
  ).toContainText("Cracked jar");
  await page.getByRole("button", { name: "Refund", exact: true }).click();
  const refund = page.getByRole("dialog", { name: `Refund ${rmaNumber}` });
  const amounts = refund.getByRole("textbox", { name: "Refund (up to $12.99)" });
  await expect(amounts).toHaveCount(2);
  await expect(refund.getByTestId("refund-total")).toHaveText("Total: $25.98");
  await amounts.nth(1).fill("6");
  await amounts.nth(1).blur();
  await expect(refund.getByTestId("refund-total")).toHaveText("Total: $18.99");
  await refund.getByRole("textbox", { name: "Reason" }).fill("Wrong item, one jar cracked");
  await refund.getByRole("button", { name: "Refund $18.99" }).click();
  await expect(refund).toBeHidden();

  // The worker's part, against the fake store: the unopened candle goes back to stock.
  for (const row of await db.returnRefund.findMany({
    where: { returnId: ret.id },
    orderBy: { seq: "asc" },
  })) {
    expect(await makeReturnRefund(db, store, { refundId: row.id })).toMatchObject({
      outcome: "succeeded",
    });
  }
  expect(store.refundsOf(woo.id).map((r) => [r.amount, r.restock_items])).toEqual([
    ["12.99", true],
    ["6.00", false],
  ]);
  expect(store.stockOf(candle.id)).toBe(11);
  await page.reload();
  await expect(page.getByTestId("return-status")).toHaveText("Closed");
  await expect(page.getByTestId("return-refund")).toHaveCount(2);
  await expect(page.getByTestId("return-refund").nth(1)).toContainText("Refunded");

  // 5. A second parcel, with no RMA: the diffuser, opened. Found by the customer's name.
  const packer2 = await tabletPacker(browser);
  let unannouncedId: string;
  try {
    const dialog = await findParcel(packer2, customerName);
    await dialog
      .getByRole("region", { name: "Completed orders" })
      .getByRole("link", { name: new RegExp(`Order #${order.number}`) })
      .click();
    await expect(packer2).toHaveURL(new RegExp(`/returns/unannounced/${order.id}$`));
    const lines = packer2.getByTestId("unannounced-line");
    // The candles are on the first return already: only the diffuser can come back.
    await expect(lines).toHaveCount(1);
    await lines.getByRole("textbox", { name: "Diffuser" }).fill("1");
    await lines.getByRole("textbox", { name: "Diffuser" }).blur();
    const rows = packer2.getByTestId("receive-row");
    await expect(rows).toHaveCount(1);
    await rows.first().getByRole("radio", { name: "Opened", exact: true }).click();
    await packer2.getByRole("button", { name: "Done" }).click();
    await expect(packer2.getByText(`Received as R${order.number}-2.`)).toBeVisible();
    await expect(packer2.getByTestId("return-status")).toHaveText("Unannounced");
    unannouncedId = (
      await db.returnRequest.findUniqueOrThrow({
        where: { rmaNumber: `R${order.number}-2` },
      })
    ).id;
    returnIds.push(unannouncedId);
  } finally {
    await packer2.context().close();
  }

  // 6. The admin rejects it: used, outside the policy. Nothing is refunded or restocked.
  await page.goto(`/returns/${unannouncedId}`);
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  const reject = page.getByRole("dialog", { name: "Reject this return?" });
  await expect(reject).toContainText("Nothing is refunded to the customer.");
  await reject.getByRole("textbox", { name: "Reason" }).fill("Used, outside the policy");
  await reject.getByRole("button", { name: "Reject return" }).click();
  await expect(reject).toBeHidden();
  await expect(page.getByTestId("return-status")).toHaveText("Rejected");
  await expect(page.getByTestId("return-closed-reason")).toHaveText("Used, outside the policy");
  await expect(page.getByTestId("return-refund")).toHaveCount(0);
  expect(store.refundsOf(woo.id)).toHaveLength(2);

  // The order's Returns panel shows both.
  await page.goto(`/orders/${order.id}`);
  const panel = page.getByTestId("returns-panel");
  await expect(panel.getByRole("link", { name: rmaNumber })).toBeVisible();
  await expect(panel.getByRole("link", { name: `R${order.number}-2` })).toBeVisible();
});
