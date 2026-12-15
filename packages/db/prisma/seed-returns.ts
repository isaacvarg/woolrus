import type { Db, DbTx } from "../src/index";
import { defaultZoneId, upsertProducts } from "./seed-orders";

// Returns dev data (SPEC-returns "Dev data", #377): a Completed order with four returns, one in
// each state an admin or a receiver works on: APPROVED (customer pays), LABEL_SENT with a fake
// return label, INSPECTED with mixed conditions, and UNANNOUNCED. Dev stack only, like the other
// demo data. Re-running adds the order once and never resets what someone changed.
//
// The order's `rawPayload` is shaped like WooCommerce's order JSON, so the refund dialog proposes
// amounts. The order only exists in Woolrus: a refund sent from the dev stack fails at the store
// (Retry or Close without refund then). Core's `returns/demo-returns.test.ts` puts the same order
// and products, with stock, in the fake store and refunds the inspected return there.

// Demo ids sit after the inserts demo's 9,800,000+ range.
const ID_BASE = 9_900_000;
export const DEMO_RETURN_ORDER = ID_BASE + 1;
export const DEMO_RETURN_ORDER_NUMBER = "9901";

/** The order's lines: 2 units each at 18.00 + 8.25% tax. Line ids are WooCommerce's. */
export const demoReturnLines = [
  { sku: "WOOL-MER-RED", wooLineItemId: ID_BASE + 101 },
  { sku: "WOOL-MER-NAVY", wooLineItemId: ID_BASE + 102 },
  { sku: "WOOL-ALP-CRM", wooLineItemId: ID_BASE + 103 },
  { sku: "NDL-CIRC-5", wooLineItemId: ID_BASE + 104 },
].map((line) => ({ ...line, quantity: 2, unitCents: 1800, taxCents: 297 }));
export const DEMO_RETURN_SHIPPING_CENTS = 600;
/** WooCommerce's id for the order's tax rate. */
export const DEMO_RETURN_TAX_RATE = 1;
/** Stock the demo products have in the fake store before a return restocks them. */
export const DEMO_RETURN_STOCK = 20;

const money = (cents: number) => (cents / 100).toFixed(2);
const totalCents =
  demoReturnLines.reduce((sum, l) => sum + l.quantity * l.unitCents + l.taxCents, 0) +
  DEMO_RETURN_SHIPPING_CENTS;

const address = {
  name: "Rosa Vega",
  address1: "88 Larkspur Ln",
  city: "Austin",
  state: "TX",
  postalCode: "78704",
  country: "US",
};

/** The parts of WooCommerce's order JSON that refunds read (`refundBasis`). */
function rawPayload(skus: Map<string, number>) {
  return {
    id: DEMO_RETURN_ORDER,
    number: DEMO_RETURN_ORDER_NUMBER,
    status: "completed",
    currency: "USD",
    total: money(totalCents),
    line_items: demoReturnLines.map((l) => ({
      id: l.wooLineItemId,
      product_id: skus.get(l.sku) ?? 0,
      sku: l.sku,
      quantity: l.quantity,
      total: money(l.quantity * l.unitCents),
      total_tax: money(l.taxCents),
      taxes: [{ id: DEMO_RETURN_TAX_RATE, total: money(l.taxCents), subtotal: money(l.taxCents) }],
    })),
    shipping_lines: [
      {
        id: ID_BASE + 199,
        method_title: "Flat rate",
        total: money(DEMO_RETURN_SHIPPING_CENTS),
        taxes: [],
      },
    ],
    refunds: [],
  };
}

/** Adds the order and its four returns unless the order is already there. Returns how many returns it added. */
export async function seedDemoReturns(db: Db, { now = new Date() }: { now?: Date } = {}) {
  if (await db.order.findUnique({ where: { wooOrderId: DEMO_RETURN_ORDER } })) return 0;
  const catalog = await upsertProducts(db);
  const products = await db.product.findMany({
    where: { sku: { in: demoReturnLines.map((l) => l.sku) } },
    select: { sku: true, wooProductId: true },
  });
  const skus = new Map(products.map((p) => [p.sku ?? "", p.wooProductId]));
  const packer = await db.user.upsert({
    where: { email: "demo-packer@example.test" },
    create: {
      name: "Pablo Packer",
      email: "demo-packer@example.test",
      roles: ["PACKER"],
      zones: { create: [{ zoneId: await defaultZoneId(db) }] },
    },
    update: {},
  });
  await db.$transaction((tx) => createReturns(tx, catalog, skus, packer.id, now));
  return 4;
}

async function createReturns(
  tx: DbTx,
  catalog: Map<string, { id: string }>,
  skus: Map<string, number>,
  packerId: string,
  now: Date,
) {
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
  const order = await tx.order.create({
    data: {
      zoneId: await defaultZoneId(tx),
      wooOrderId: DEMO_RETURN_ORDER,
      number: DEMO_RETURN_ORDER_NUMBER,
      wooStatus: "completed",
      currency: "USD",
      customerName: address.name,
      customerEmail: "rosa@example.test",
      shippingAddress: address,
      billingAddress: address,
      totalCents,
      shippingMethod: "Flat rate",
      orderedAt: daysAgo(20),
      wooModifiedAt: daysAgo(17),
      syncedAt: daysAgo(17),
      rawPayload: rawPayload(skus),
      status: "COMPLETED",
      statusChangedAt: daysAgo(17),
      completedAt: daysAgo(17),
    },
  });
  await tx.orderStageEvent.createMany({
    data: [
      { orderId: order.id, fromStatus: null, toStatus: "PENDING", at: daysAgo(20) },
      { orderId: order.id, fromStatus: "PENDING", toStatus: "COMPLETED", at: daysAgo(17) },
    ],
  });
  const items: string[] = [];
  for (const line of demoReturnLines) {
    const product = catalog.get(line.sku);
    if (!product) throw new Error(`Demo return uses unknown SKU ${line.sku}`);
    const item = await tx.orderItem.create({
      data: {
        orderId: order.id,
        wooLineItemId: line.wooLineItemId,
        productId: product.id,
        name: (await tx.product.findUniqueOrThrow({ where: { id: product.id } })).name,
        sku: line.sku,
        quantity: line.quantity,
        unitPriceCents: line.unitCents,
        pickStatus: "PICKED",
        pickedQuantity: line.quantity,
        pickedAt: daysAgo(18),
      },
    });
    items.push(item.id);
  }
  const [red, navy, alpaca, needles] = items as [string, string, string, string];
  const rma = (n: number) => `R${DEMO_RETURN_ORDER_NUMBER}-${n}`;

  // 1. Expected, the customer pays to send it.
  await tx.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber: rma(1),
      status: "APPROVED",
      reason: "Wrong colour",
      createdAt: daysAgo(6),
      items: { create: [{ orderItemId: red, quantity: 2 }] },
    },
  });

  // 2. Our mistake: we bought the return label (fake ShipStation, no PDF stored).
  const labelSent = await tx.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber: rma(2),
      status: "LABEL_SENT",
      reason: "Sent navy instead of red",
      prepaidLabel: true,
      prepaidReason: "Our error: Wrong item",
      createdAt: daysAgo(5),
      items: { create: [{ orderItemId: navy, quantity: 1 }] },
    },
  });
  await tx.shippingLabel.create({
    data: {
      returnId: labelSent.id,
      status: "ACTIVE",
      provider: "SHIPSTATION",
      idempotencyKey: "demo-return-label-1",
      providerLabelId: "se-demo-return-1",
      trackingNumber: "9402100000000000990102",
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      costCents: 845,
      currency: "USD",
      purchasedAt: daysAgo(5),
    },
  });

  // 3. Received and inspected: one unit back to stock, one damaged.
  await tx.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber: rma(3),
      status: "INSPECTED",
      reason: "Too scratchy",
      createdAt: daysAgo(4),
      receivedAt: daysAgo(1),
      receivedById: packerId,
      items: {
        create: [
          {
            orderItemId: alpaca,
            quantity: 1,
            condition: "UNOPENED",
            restock: true,
            inspectedAt: daysAgo(1),
            inspectedById: packerId,
          },
          {
            orderItemId: alpaca,
            quantity: 1,
            condition: "DAMAGED",
            restock: false,
            inspectedAt: daysAgo(1),
            inspectedById: packerId,
          },
        ],
      },
    },
  });

  // 4. A parcel that came without an RMA number, waiting for an admin.
  await tx.returnRequest.create({
    data: {
      orderId: order.id,
      rmaNumber: rma(4),
      status: "UNANNOUNCED",
      reason: "Arrived without an RMA",
      createdById: packerId,
      createdAt: daysAgo(1),
      receivedAt: daysAgo(1),
      receivedById: packerId,
      items: {
        create: [
          {
            orderItemId: needles,
            quantity: 1,
            condition: "OPENED",
            restock: false,
            inspectedAt: daysAgo(1),
            inspectedById: packerId,
          },
        ],
      },
    },
  });
}
