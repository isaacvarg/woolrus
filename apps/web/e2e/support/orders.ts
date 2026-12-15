import type { Page } from "@playwright/test";
import { orderAddressKey } from "@woolrus/core";
import { createDb, type WorkflowStatus } from "@woolrus/db";

const db = createDb();

/** The default zone (Standard), which the zones migration creates. */
async function defaultZoneWhere() {
  return db.zone.findFirstOrThrow({ where: { isDefault: true }, select: { id: true } });
}

const address = {
  name: "E2E Customer",
  address1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

// Far above the demo seed's 9,000,001+ and anything the dev store will reach; random because the
// desktop and tablet projects create orders at the same time.
const nextWooId = () => 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

export type ProductSize = { weightOz: number; lengthIn: number; widthIn: number; heightIn: number };

/** Orders this worker created, for `deleteCreatedOrders`. */
const created: string[] = [];
/** Products made with `ownProduct`, deleted after their orders. */
const createdProducts: string[] = [];

/**
 * Creates an order straight in the database, as `store-sync` would import it. Each test gives it a
 * unique customer name and searches for it, so tests running in parallel never see each other's
 * orders (or the demo seed's) in a queue.
 */
export async function createOrder({
  customerName = `E2E ${crypto.randomUUID()}`,
  status = "PENDING",
  priority = 0,
  quantity = 2,
  statusChangedAt = new Date(),
  orderedAt = new Date(),
  rushOrderLine = false,
  sku = "E2E-SKU",
  lineName = "E2E item",
  extraLines = [],
  attributes = [],
  ownProduct = false,
  productSize,
  street = address.address1,
  zoneId,
}: {
  customerName?: string;
  status?: WorkflowStatus;
  /** Defaults to the default zone (Standard). */
  zoneId?: string;
  priority?: number;
  quantity?: number;
  statusChangedAt?: Date;
  orderedAt?: Date;
  /** Adds a line for a non-physical product, like the store's Rush Order. */
  rushOrderLine?: boolean;
  /** The first line's SKU, e.g. one a test's priority rule matches. */
  sku?: string;
  /** The first line's name, e.g. one a pick group's "name contains" filter matches. */
  lineName?: string;
  /** More physical lines by name, with no product, e.g. to mix an order a pick group matches. */
  extraLines?: string[];
  /** The first line's size and checkout options, as sync stores them. */
  attributes?: { name: string; option: string }[];
  /** Gives the first line a product of its own (deleted with the order), e.g. to link a barcode to. */
  ownProduct?: boolean;
  /** The own product's weight (oz) and dimensions (in), e.g. for a box suggestion. Implies ownProduct. */
  productSize?: ProductSize;
  /** The shipping address's first line, e.g. one the fake ShipStation corrects ("… Street"). */
  street?: string;
} = {}) {
  const wooOrderId = nextWooId();
  const now = new Date();
  const rushOrder = rushOrderLine ? await rushOrderProduct() : null;
  const product =
    ownProduct || productSize
      ? await db.product.create({
          data: {
            wooProductId: wooOrderId,
            type: "simple",
            name: "E2E item",
            sku: `E2E-${wooOrderId}`,
            ...productSize,
            rawPayload: {},
            syncedAt: now,
          },
        })
      : null;
  if (product) createdProducts.push(product.id);
  const order = await db.order.create({
    data: {
      zone: { connect: zoneId ? { id: zoneId } : await defaultZoneWhere() },
      wooOrderId,
      number: String(wooOrderId),
      wooStatus: "processing",
      currency: "USD",
      customerName,
      shippingAddress: { ...address, address1: street },
      billingAddress: address,
      // As import sets it (SPEC-combined-orders).
      addressKey: orderAddressKey({
        shipTo: null,
        shippingAddress: { ...address, address1: street },
      }),
      totalCents: 1000,
      orderedAt,
      wooModifiedAt: now,
      syncedAt: now,
      rawPayload: {},
      status,
      statusChangedAt,
      priority,
      items: {
        create: [
          {
            wooLineItemId: wooOrderId,
            productId: product?.id ?? null,
            sku,
            name: lineName,
            quantity,
            unitPriceCents: 500,
            attributes,
          },
          ...extraLines.map((name, index) => ({
            wooLineItemId: wooOrderId + 10 + index,
            sku: `E2E-EXTRA-${wooOrderId}-${index}`,
            name,
            quantity: 1,
            unitPriceCents: 500,
          })),
          ...(rushOrder
            ? [
                {
                  wooLineItemId: wooOrderId + 1,
                  productId: rushOrder.id,
                  sku: rushOrder.sku,
                  name: rushOrder.name,
                  quantity: 1,
                  unitPriceCents: 1500,
                },
              ]
            : []),
        ],
      },
    },
  });
  created.push(order.id);
  return order;
}

/**
 * Changes an order the way time does (an SLA passing, a claim expiring): with no `order_changed`
 * notify, so only a refetch shows it.
 */
export async function changeOrderQuietly(id: string, data: { priority: number }) {
  await db.order.update({ where: { id }, data });
}

/** Marks an order anonymized the way the PII purge leaves it: no name, only the coarse address kept. */
export async function markAnonymized(id: string) {
  await db.order.update({
    where: { id },
    data: {
      customerName: "",
      customerEmail: null,
      customerNote: null,
      shippingAddress: { state: "TX", postalCode: "78701", country: "US" },
      piiRedactedAt: new Date(),
    },
  });
}

const RUSH_ORDER_WOO_ID = 999_999_999;

/** One shared non-physical product, kept between runs (orders using it are deleted, it isn't). */
async function rushOrderProduct() {
  const where = { wooProductId: RUSH_ORDER_WOO_ID };
  const product = { type: "simple", name: "E2E Rush Order", sku: "E2E-RUSH", physical: false };
  try {
    return await db.product.upsert({
      where,
      update: {},
      create: { ...where, ...product, rawPayload: {}, syncedAt: new Date() },
    });
  } catch {
    // Both projects' workers may create it at once: the loser reads the winner's row.
    return db.product.findUniqueOrThrow({ where });
  }
}

/**
 * Removes the orders this worker created (lines, events and packages cascade), so the dev stack's
 * queues keep showing the demo orders. Workers are separate processes, so another project's
 * orders are never touched while its tests still use them. Their labels go first: labels keep their
 * order (Restrict).
 */
export async function deleteCreatedOrders() {
  const ids = created.splice(0);
  await db.shippingLabel.deleteMany({ where: { orderId: { in: ids } } });
  await db.order.deleteMany({ where: { id: { in: ids } } });
  await db.product.deleteMany({ where: { id: { in: createdProducts.splice(0) } } });
}

/** Picks an action from the order page's More menu (#321); `options` go to the menu's click. */
export async function chooseOrderAction(
  page: Page,
  name: string,
  options?: { timeout?: number },
): Promise<void> {
  await page.getByRole("button", { name: "More actions" }).click(options);
  await page.getByRole("menuitem", { name }).click();
}

/** Opens the order page's More menu when it has one, to check what it offers (#321). */
export async function openOrderMenu(page: Page): Promise<void> {
  const more = page.getByRole("button", { name: "More actions" });
  if ((await more.count()) > 0) await more.click();
}
