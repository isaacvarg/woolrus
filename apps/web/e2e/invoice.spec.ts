import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders, markAnonymized, openOrderMenu } from "./support/orders";
import { ensureShipFrom } from "./support/rates";

// The invoice print page (SPEC-freight "Pallet paperwork", #243): any order, `invoice.print`, read
// from the stored store payload. The payload below is the sample invoice's (order 27031) with a
// made-up customer: one line of two, UPS Ground, a courtesy discount fee and no tax.

const db = createDb();
test.afterAll(deleteCreatedOrders);

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const customer = {
  first_name: "Dana",
  last_name: "Reyes",
  company: "Harbor Bath Supply",
  address_1: "100 Example Way",
  address_2: "",
  city: "San Clemente",
  state: "CA",
  postcode: "92672",
  country: "US",
  phone: "555-555-0142",
};

/** An order whose stored payload is the sample invoice's; its one line weighs 11 lb. */
async function sampleOrder() {
  const order = await createOrder({
    quantity: 2,
    productSize: { weightOz: 176, lengthIn: 12, widthIn: 10, heightIn: 4 },
  });
  const line = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  await db.order.update({
    where: { id: order.id },
    data: {
      rawPayload: {
        id: order.wooOrderId,
        number: order.number,
        currency: "USD",
        payment_method_title: "Visa ending in 2268",
        billing: { ...customer, email: "dana@example.test" },
        shipping: customer,
        line_items: [
          {
            id: line.wooLineItemId,
            name: "Foaming Bath Salts - Medium | 10lb Bag",
            sku: "BASE9024G",
            quantity: 2,
            subtotal: "110.00",
            total: "110.00",
            price: 55,
          },
        ],
        shipping_lines: [{ method_title: "UPS Ground", total: "25.94" }],
        fee_lines: [{ name: "Courtesy Shipping Discount", total: "-7.78" }],
        coupon_lines: [],
        discount_total: "0.00",
        shipping_total: "25.94",
        total_tax: "0.00",
        total: "128.16",
      },
    },
  });
  return order;
}

async function storeName(): Promise<string> {
  await ensureShipFrom();
  const { shipFromAddress } = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
  const shipFrom = shipFromAddress as { company?: string; name: string };
  return shipFrom.company || shipFrom.name;
}

const invoice = (page: Page) => page.getByTestId("invoice");

test("QA prints the invoice from the order page, laid out like the store's", async ({ page }) => {
  const order = await sampleOrder();
  const store = await storeName();
  await signInAs(page, ["QA"]);

  await page.goto(`/orders/${order.id}`);
  await page.getByRole("button", { name: "More actions" }).click(slowRender);
  const print = page.getByRole("menuitem", { name: "Print invoice" });
  await expect(print).toBeVisible();
  await expect(print).toHaveAttribute("href", `/print/orders/${order.id}/invoice?print=1`);
  await expect(print).toHaveAttribute("target", "_blank");

  // Without `print=1`: the print dialog would block the test.
  await page.goto(`/print/orders/${order.id}/invoice`);
  await expect(invoice(page)).toBeVisible(slowRender);
  await expect(page.getByRole("heading", { name: "Invoice", level: 1 })).toBeVisible();
  await expect(invoice(page)).toContainText(store);

  const billTo = page.getByTestId("invoice-bill-to");
  for (const text of [
    "Dana Reyes",
    "Harbor Bath Supply",
    "100 Example Way",
    "San Clemente, CA 92672",
    "dana@example.test",
    "555-555-0142",
  ]) {
    await expect(billTo).toContainText(text);
  }
  const shipTo = page.getByTestId("invoice-ship-to");
  await expect(shipTo).toContainText("Ship To:");
  await expect(shipTo).toContainText("Harbor Bath Supply");
  await expect(shipTo).not.toContainText("dana@example.test");

  await expect(invoice(page)).toContainText(`Order Number:${order.number}`);
  await expect(invoice(page)).toContainText("Payment Method:Visa ending in 2268");

  const line = page.getByRole("row", { name: /Foaming Bath Salts/ });
  await expect(line).toContainText("SKU: BASE9024G");
  await expect(line).toContainText("Weight: 11 lb");
  await expect(line.getByRole("cell").nth(1)).toHaveText("2");
  await expect(line.getByRole("cell").nth(2)).toHaveText("$110.00");

  const totals = page.getByTestId("invoice-totals");
  const total = (label: string) => totals.getByRole("row", { name: new RegExp(`^${label}`) });
  await expect(total("Subtotal")).toContainText("$110.00");
  await expect(total("Shipping")).toContainText("$25.94 via UPS Ground");
  await expect(total("Courtesy Shipping Discount")).toContainText("-$7.78");
  await expect(total("Tax")).toContainText("$0.00");
  await expect(total("Total")).toContainText("$128.16");
});

test("a packer has no Print invoice button and can't open the page", async ({ page }) => {
  const order = await sampleOrder();
  await signInAs(page, ["PACKER"]);

  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-customer")).toBeVisible(slowRender);
  await openOrderMenu(page);
  await expect(page.getByRole("menuitem", { name: "Print invoice" })).toHaveCount(0);

  await page.goto(`/print/orders/${order.id}/invoice`);
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission" }),
  ).toBeVisible(slowRender);
  await expect(invoice(page)).toHaveCount(0);
});

test("a purged order's invoice shows the customer removed", async ({ page }) => {
  const order = await sampleOrder();
  await markAnonymized(order.id);
  await db.order.update({
    where: { id: order.id },
    data: { rawPayload: { id: order.wooOrderId, total: "128.16", redacted: true } },
  });
  await signInAs(page, ["ADMIN"]);

  await page.goto(`/print/orders/${order.id}/invoice`);
  await expect(invoice(page)).toBeVisible(slowRender);
  await expect(page.getByTestId("invoice-bill-to")).toHaveText("Customer details removed");
  await expect(page.getByTestId("invoice-ship-to")).toContainText("Customer details removed");
  await expect(invoice(page)).not.toContainText("Dana Reyes");
  await expect(page.getByRole("row", { name: /E2E item/ })).toContainText("$10.00");
  await expect(page.getByTestId("invoice-totals")).toContainText("$128.16");
});
