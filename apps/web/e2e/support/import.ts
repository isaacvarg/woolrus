import type { Page } from "@playwright/test";
import { FakeStoreAdapter, type StoreAdapter } from "@woolrus/core";
import { createDb, type Role } from "@woolrus/db";
import { signInAs } from "./auth";

// Helpers for journeys that import an order through store-sync's real `syncOrders`, fed by an
// in-memory store, and then work it as a zone's crew.

const db = createDb();

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

// Far above the demo seed's ids; random because both projects run at once.
const randomWooId = () => 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

/**
 * A store with one new `processing` order shipped by `method`, for `syncOrders` to import: one line
 * of `quantity` (4) × `item`, shipped to Austin. The line's product is `product`'s Woo id, or by
 * default one not in the catalog, so nothing touches real products.
 */
export function storeWithOrder(
  customer: string,
  method: string,
  {
    sku,
    item,
    product = 0,
    quantity = 4,
  }: { sku: string; item: string; product?: number; quantity?: number },
): { store: StoreAdapter; wooOrderId: number } {
  const wooOrderId = randomWooId();
  const fake = new FakeStoreAdapter();
  const name = { first_name: "E2E", last_name: customer };
  const created = fake.addOrder({
    billing: { ...name, email: "freight@example.test" },
    shipping: {
      ...name,
      address_1: "500 Industrial Blvd",
      city: "Austin",
      state: "TX",
      postcode: "78744",
      country: "US",
    },
    shipping_lines: [{ method_title: method, total: "0.00" }],
    lines: [{ id: wooOrderId, product, name: item, sku, quantity }],
  });
  const order = { ...created, id: wooOrderId, number: String(wooOrderId) };
  // The fake numbers orders from 1000, which other imports use: this one gets an id of its own.
  // (A Proxy can't stand in: the fake keeps `#private` fields.)
  fake.getOrder = async (id) => (id === wooOrderId ? order : null);
  return { store: fake, wooOrderId };
}

/** Signs in a fresh user with `role` who works in `zoneId` only. */
export async function crew(page: Page, role: Role, zoneId: string) {
  const user = await signInAs(page, [role]);
  await db.userZone.deleteMany({ where: { userId: user.id } });
  await db.userZone.create({ data: { userId: user.id, zoneId } });
  return user;
}

/** Opens a queue, searches it, and returns the order's row. */
export async function openInQueue(page: Page, path: string, search: string, number: string) {
  await page.goto(path);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(search, slowRender);
  return page.getByRole("row", { name: new RegExp(number) });
}
