import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import recorded from "../adapters/woocommerce/__fixtures__/invoice-orders.json" with {
  type: "json",
};
import { redactedPayload } from "../operations/anonymize";
import { getInvoice, type InvoiceOrder, toInvoice } from "./invoice";

// Recorded from the dev store (see the fixtures README): [0] is shaped like the sample invoice
// 27031 (one line of two, UPS Ground, a "Courtesy Shipping Discount" fee of -7.78, no tax), [1]
// has a positive fee, [2] three lines including a variation.
const [sample, withFee, multiLine] = recorded as [
  (typeof recorded)[number],
  (typeof recorded)[number],
  (typeof recorded)[number],
];

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error("the fixture has no lines");
  return item;
}

/** The order row as import stores it for `payload`, with catalog weights by line. */
function stored(
  payload: (typeof recorded)[number],
  weights: Record<number, number | null> = {},
  overrides: Partial<InvoiceOrder> = {},
): InvoiceOrder {
  return {
    number: payload.number,
    orderedAt: new Date(`${payload.date_created_gmt}Z`),
    currency: payload.currency,
    totalCents: Math.round(Number(payload.total) * 100),
    paymentMethod: payload.payment_method_title,
    shippingMethod: payload.shipping_lines[0]?.method_title ?? null,
    shippingChargedCents: Math.round(Number(payload.shipping_total) * 100),
    piiRedactedAt: null,
    rawPayload: payload,
    items: payload.line_items.map((l) => ({
      wooLineItemId: l.id,
      name: l.name,
      sku: l.sku || null,
      quantity: l.quantity,
      unitPriceCents: Math.round(l.price * 100),
      weightOz: weights[l.id] ?? null,
    })),
    ...overrides,
  };
}

describe("toInvoice", () => {
  it("lays out the sample order: shipping, a discount fee, zero tax", () => {
    const line = first(sample.line_items);
    const invoice = toInvoice(stored(sample, { [line.id]: 176 }), "Essentials by Catalina");
    expect(invoice).toEqual({
      storeName: "Essentials by Catalina",
      number: sample.number,
      orderedAt: new Date(`${sample.date_created_gmt}Z`),
      currency: "USD",
      paymentMethod: "Visa ending in 2268",
      redacted: false,
      billTo: {
        name: "Dana Reyes",
        company: "Harbor Bath Supply",
        address1: "100 Example Way",
        city: "San Clemente",
        state: "CA",
        postalCode: "92672",
        country: "US",
        email: "dana@example.test",
        phone: "555-555-0142",
      },
      shipTo: {
        name: "Dana Reyes",
        company: "Harbor Bath Supply",
        address1: "100 Example Way",
        city: "San Clemente",
        state: "CA",
        postalCode: "92672",
        country: "US",
        phone: "555-555-0142",
      },
      lines: [
        {
          name: "Vitamin C Serum 1oz",
          sku: "SERUM-VC-1",
          weightOz: 176,
          quantity: 2,
          totalCents: 11000,
        },
      ],
      subtotalCents: 11000,
      shipping: { totalCents: 2594, method: "UPS Ground" },
      adjustments: [{ kind: "fee", name: "Courtesy Shipping Discount", amountCents: -778 }],
      taxCents: 0,
      totalCents: 12816,
    });
  });

  it("shows a positive fee and a ship-to that differs from the bill-to", () => {
    const invoice = toInvoice(stored(withFee), null);
    expect(invoice.storeName).toBeNull();
    expect(invoice.billTo).toMatchObject({ name: "Sam Ortiz", address2: "Suite 4" });
    expect(invoice.billTo?.company).toBeUndefined();
    expect(invoice.shipTo).toMatchObject({ company: "Ortiz Spa", city: "Houston" });
    expect(invoice.shipTo?.phone).toBeUndefined();
    expect(invoice.adjustments).toEqual([{ kind: "fee", name: "Liftgate fee", amountCents: 7500 }]);
    expect(invoice.shipping).toEqual({ totalCents: 0, method: "LTL Freight" });
    expect(invoice.subtotalCents).toBe(2400);
    expect(invoice.totalCents).toBe(9900);
    expect(invoice.lines[0]).toMatchObject({ quantity: 3, totalCents: 2400, weightOz: null });
  });

  it("lists every line of a multi-line order, in order", () => {
    const invoice = toInvoice(stored(multiLine), "Store");
    expect(invoice.lines.map((l) => [l.name, l.sku, l.quantity, l.totalCents])).toEqual([
      ["Lavender Bar Soap", "SOAP-LAV", 4, 3200],
      ["Vitamin C Serum 1oz", "SERUM-VC-1", 1, 2400],
      ["Body Lotion - 16oz", "LOTION-16", 2, 4400],
    ]);
    expect(invoice.subtotalCents).toBe(10000);
    expect(invoice.adjustments).toEqual([]);
    expect(invoice.paymentMethod).toBe("Mastercard ending in 4444");
    expect(invoice.totalCents).toBe(10950);
  });

  it("shows coupons as one discount row, and lines before the discount", () => {
    const line = first(multiLine.line_items);
    const payload = {
      ...multiLine,
      discount_total: "5.00",
      total: "104.50",
      coupon_lines: [{ id: 1, code: "spring", discount: "5.00" }],
      line_items: [{ ...line, total: "27.00" }, ...multiLine.line_items.slice(1)],
    };
    const invoice = toInvoice(stored(payload as typeof multiLine), "Store");
    expect(invoice.lines[0]?.totalCents).toBe(3200);
    expect(invoice.subtotalCents).toBe(10000);
    expect(invoice.adjustments).toEqual([
      { kind: "discount", codes: ["spring"], amountCents: -500 },
    ]);
    expect(invoice.totalCents).toBe(10450);
  });

  it("shows a purged order with its customer removed and its lines from the order", () => {
    const line = first(sample.line_items);
    const purged = stored(
      sample,
      { [line.id]: 176 },
      {
        piiRedactedAt: new Date(),
        rawPayload: redactedPayload(sample as never),
        paymentMethod: "Visa ending in 2268",
      },
    );
    const invoice = toInvoice(purged, "Store");
    expect(invoice).toMatchObject({
      redacted: true,
      billTo: null,
      shipTo: null,
      number: sample.number,
      paymentMethod: "Visa ending in 2268",
      lines: [{ name: line.name, sku: line.sku, weightOz: 176, quantity: 2, totalCents: 11000 }],
      subtotalCents: 11000,
      shipping: { totalCents: 2594, method: "UPS Ground" },
      adjustments: [],
      taxCents: null,
      totalCents: 12816,
    });
  });

  it("bills a purged order's pack once, without its component lines", () => {
    const pack = {
      wooLineItemId: 501,
      name: "Base 4 Pack",
      sku: "BASE-4P",
      quantity: 2,
      unitPriceCents: 21996,
      weightOz: null,
    };
    // The kit's components: what the floor picks, not what the customer bought.
    const component = {
      wooLineItemId: null,
      name: "Base",
      sku: "BASE",
      quantity: 8,
      unitPriceCents: 5499,
      weightOz: 40,
    };
    const invoice = toInvoice(
      stored(sample, {}, { rawPayload: { redacted: true }, items: [pack, component] }),
      "Store",
    );
    expect(invoice.lines).toEqual([
      { name: "Base 4 Pack", sku: "BASE-4P", weightOz: null, quantity: 2, totalCents: 43992 },
    ]);
    expect(invoice.subtotalCents).toBe(43992);
  });

  it("reads an empty payload without throwing", () => {
    const invoice = toInvoice(
      { ...stored(sample), rawPayload: {}, items: [], shippingMethod: null },
      null,
    );
    expect(invoice).toMatchObject({
      lines: [],
      billTo: {},
      shipTo: {},
      shipping: null,
      adjustments: [],
      taxCents: null,
      totalCents: 12816,
    });
  });
});

describe("getInvoice", () => {
  const db: Db = testDb();
  afterAll(() => db.$disconnect());
  beforeEach(() => resetDb(db));

  async function sampleOrder() {
    const line = first(sample.line_items);
    const { order, items } = await createOrder(db, {
      number: sample.number,
      lines: [{ name: line.name, sku: line.sku, quantity: 2, size: { weightOz: 176 } }],
    });
    await db.order.update({ where: { id: order.id }, data: { rawPayload: sample } });
    await db.orderItem.update({
      where: { id: first(items).id },
      data: { wooLineItemId: line.id },
    });
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, shipFromAddress: { name: "Shipping desk", company: "Woolrus Soap Co" } },
      update: { shipFromAddress: { name: "Shipping desk", company: "Woolrus Soap Co" } },
    });
    return order;
  }

  it.each([["ADMIN"], ["SCHEDULER"], ["QA"]] as const)(
    "gives %s the invoice, with the store name and catalog weight",
    async (role) => {
      const order = await sampleOrder();
      const actor = await createActor(db, [role]);
      const invoice = await getInvoice(db, actor, { id: order.id });
      expect(invoice.storeName).toBe("Woolrus Soap Co");
      expect(invoice.lines).toEqual([
        {
          name: "Vitamin C Serum 1oz",
          sku: "SERUM-VC-1",
          weightOz: 176,
          quantity: 2,
          totalCents: 11000,
        },
      ]);
      expect(invoice.totalCents).toBe(12816);
    },
  );

  it.each([["PICKER"], ["PACKER"]] as const)("refuses %s", async (role) => {
    const order = await sampleOrder();
    const actor = await createActor(db, [role]);
    await expect(getInvoice(db, actor, { id: order.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });

  it("is NOT_FOUND for an unknown order", async () => {
    const actor = await createActor(db, ["ADMIN"]);
    await expect(
      getInvoice(db, actor, { id: "01900000-0000-7000-8000-000000000000" }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("falls back to the ship-from name when there is no company", async () => {
    const order = await sampleOrder();
    await db.settings.update({ where: { id: 1 }, data: { shipFromAddress: { name: "Desk" } } });
    const actor = await createActor(db, ["ADMIN"]);
    expect((await getInvoice(db, actor, { id: order.id })).storeName).toBe("Desk");
  });
});
