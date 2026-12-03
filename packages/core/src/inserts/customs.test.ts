import type { Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { getInvoice, toInvoice } from "../freight/invoice";
import {
  buildCustoms,
  customsLines,
  customsOrderItemInclude,
  customsProducts,
} from "../shipping/customs";
import { pushToWoo } from "../shipping/woo-push";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";

// SPEC-inserts "Customs, prices and weights" and success criteria 12 and 13 (ticket #329): an
// inserted unit is declared at its rule's customs value (a hand-added line's own), per component
// for a kit; totals and invoices don't move; and nothing inserted ever reaches the store.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
let shirtWooId: number;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
  shirtWooId = store.addProduct({ name: "Shirt", sku: "SHIRT", price: "20.00" }).id;
  await syncProducts(db, store, { now: store.now() });
  await db.product.updateMany({
    where: { sku: "SHIRT" },
    data: { hsCode: "610910", countryOfOrigin: "US", weightOz: 6 },
  });
});

const canada = {
  first_name: "Test",
  last_name: "Customer",
  company: "",
  address_1: "1 Rue King",
  address_2: "",
  city: "Toronto",
  state: "ON",
  postcode: "M5V 2T6",
  country: "CA",
  phone: "",
};

let wooId = 8000;
async function sample(name: string, sku: string, hsCode: string) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      priceCents: 500,
      weightOz: 4,
      hsCode,
      countryOfOrigin: "US",
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

/** The Woolrus-only Autumn sample pack: five 4 oz samples, each with its own HS code. */
async function autumnPack() {
  const samples = await Promise.all(
    ["Cinnamon", "Pumpkin", "Apple", "Maple", "Clove"].map((scent, i) =>
      sample(`${scent} 4 oz sample`, `SAMPLE${i}`, `33074${i}`),
    ),
  );
  const kit = await db.kit.create({
    data: {
      name: "Autumn sample pack",
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
  return { kit, samples };
}

let position = 0;
const rule = (name: string, data: Partial<Prisma.InsertRuleUncheckedCreateInput>) =>
  db.insertRule.create({ data: { name, position: position++, ...data } });

/** Imports a one-shirt order shipping to Canada, through the real import (inserts run there). */
async function importCanadianOrder() {
  const woo = store.addOrder({ lines: [{ product: shirtWooId, quantity: 1 }], shipping: canada });
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  expect(result).toMatchObject({ status: "SUCCEEDED", failed: 0 });
  const order = await db.order.findUniqueOrThrow({ where: { wooOrderId: woo.id } });
  return { woo, order };
}

/** The declaration for every line of the order, as one package holding all of them. */
async function declare(orderId: string) {
  const rows = await db.orderItem.findMany({
    where: { orderId },
    include: customsOrderItemInclude,
    orderBy: { createdAt: "asc" },
  });
  const result = buildCustoms(
    customsLines(rows.map((orderItem) => ({ quantity: orderItem.quantity, orderItem }))),
  );
  if (!result.complete) throw new Error(`incomplete: ${result.missing.join(", ")}`);
  return result.customs.items.map((i) => ({
    sku: i.sku,
    quantity: i.quantity,
    valueCents: i.valueCents,
    hsCode: i.hsCode,
    weightOz: i.weightOz,
  }));
}

describe("customs for inserted lines", () => {
  it("declares the Autumn pack's five samples at the rule's $1, with their own HS codes (SC 12)", async () => {
    const { kit } = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });

    const { order } = await importCanadianOrder();

    expect(await declare(order.id)).toEqual([
      { sku: "SHIRT", quantity: 1, valueCents: 2000, hsCode: "610910", weightOz: 6 },
      ...[0, 1, 2, 3, 4].map((i) => ({
        sku: `SAMPLE${i}`,
        quantity: 1,
        valueCents: 100,
        hsCode: `33074${i}`,
        weightOz: 4,
      })),
    ]);
  });

  it("declares a product insert at its rule's value per unit, times the units", async () => {
    const [soap] = await Promise.all([sample("Soap sample", "SOAP-S", "340111")]);
    await rule("Soap", { productId: soap?.id, quantity: 3, customsValueCents: 250 });

    const { order } = await importCanadianOrder();

    expect(await declare(order.id)).toContainEqual({
      sku: "SOAP-S",
      quantity: 3,
      valueCents: 750,
      hsCode: "340111",
      weightOz: 12,
    });
  });

  it("declares a hand-added line at its own value, and a hand-added kit's components at the kit line's", async () => {
    const { kit, samples } = await autumnPack();
    const admin = await createActor(db, ["ADMIN"]);
    const soap = await sample("Soap sample", "SOAP-S", "340111");
    const { order } = await importCanadianOrder();
    const byHand = {
      orderId: order.id,
      insertedById: admin.userId as string,
      insertReason: "Sorry for the delay",
      unitPriceCents: 0,
    };
    await db.orderItem.create({
      data: {
        ...byHand,
        productId: soap.id,
        name: soap.name,
        sku: soap.sku,
        quantity: 2,
        insertCustomsValueCents: 300,
      },
    });
    const pack = await db.orderItem.create({
      data: {
        ...byHand,
        kitId: kit.id,
        kitVersion: 1,
        name: kit.name,
        quantity: 1,
        insertCustomsValueCents: 50,
      },
    });
    for (const s of samples) {
      await db.orderItem.create({
        data: {
          orderId: order.id,
          soldAsId: pack.id,
          productId: s.id,
          name: s.name,
          sku: s.sku,
          quantity: 1,
          unitPriceCents: 0,
        },
      });
    }

    const items = await declare(order.id);

    expect(items).toContainEqual(expect.objectContaining({ sku: "SOAP-S", valueCents: 600 }));
    expect(items.filter((i) => i.sku?.startsWith("SAMPLE")).map((i) => i.valueCents)).toEqual([
      50, 50, 50, 50, 50,
    ]);
  });
});

describe("totals and invoices (SC 12)", () => {
  it("leaves the order total and both invoice branches as the store sold them", async () => {
    const { kit } = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });
    const admin = await createActor(db, ["ADMIN"]);

    const { woo, order } = await importCanadianOrder();

    expect(await db.orderItem.count({ where: { orderId: order.id } })).toBe(7);
    expect(order.totalCents).toBe(Math.round(Number(woo.total) * 100));
    // From the stored payload.
    const invoice = await getInvoice(db, admin, { id: order.id });
    expect(invoice.lines.map((l) => [l.sku, l.quantity, l.totalCents])).toEqual([
      ["SHIRT", 1, 2000],
    ]);
    expect(invoice.subtotalCents).toBe(2000);
    // From the order's own lines (a purged payload): still only the store's line.
    const rows = await db.orderItem.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: "asc" },
    });
    const purged = toInvoice(
      { ...order, rawPayload: {}, items: rows.map((r) => ({ ...r, weightOz: null })) },
      null,
    );
    expect(purged.lines.map((l) => [l.sku, l.quantity, l.totalCents])).toEqual([
      ["SHIRT", 1, 2000],
    ]);
    expect(purged.subtotalCents).toBe(2000);
    expect(purged.totalCents).toBe(order.totalCents);
  });
});

describe("the customs editor", () => {
  it("lists inserted products as floor products on an international order, and as missing data", async () => {
    const { kit, samples } = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });
    const bare = await db.product.create({
      data: {
        wooProductId: wooId++,
        type: "simple",
        name: "Bare sample",
        sku: "BARE",
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await rule("Bare", { productId: bare.id });
    const admin = await createActor(db, ["ADMIN"]);

    await importCanadianOrder();

    const international = await customsProducts(db, admin, { filter: "international" });
    expect(international.items.map((p) => p.sku).sort()).toEqual(
      ["BARE", "SHIRT", ...samples.map((s) => s.sku as string)].sort(),
    );
    expect(international.items.every((p) => p.onInternationalOrder)).toBe(true);
    const missing = await customsProducts(db, admin, { filter: "missing" });
    expect(missing.items).toEqual([
      expect.objectContaining({ sku: "BARE", missing: true, onInternationalOrder: true }),
    ]);
  });
});

describe("never in Woo (SC 13)", () => {
  it("pushes no inserted line: the store order keeps its lines and total, and no write names an insert", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const woo = store.addOrder();
    const before = await store.getOrder(woo.id);
    const built = await createOrder(db, {
      status: "COMPLETED",
      lines: [{ sku: "SHIRT-W", name: "Shirt" }],
      packages: [{ items: [{ line: 0, quantity: 1 }], label: "ACTIVE" }],
    });
    const soap = await sample("Soap sample", "SOAP-S", "340111");
    const insert = await rule("Soap rule", { productId: soap.id });
    const byRule = await db.orderItem.create({
      data: {
        orderId: built.order.id,
        insertRuleId: insert.id,
        productId: soap.id,
        name: soap.name,
        sku: soap.sku,
        quantity: 1,
        unitPriceCents: 0,
      },
    });
    const byHand = await db.orderItem.create({
      data: {
        orderId: built.order.id,
        insertedById: admin.userId as string,
        insertCustomsValueCents: 200,
        insertReason: "Goodwill",
        productId: soap.id,
        name: "Hand-added soap",
        sku: "SOAP-H",
        quantity: 1,
        unitPriceCents: 0,
      },
    });
    const [pkg] = built.packages;
    if (!pkg) throw new Error("missing package");
    await db.packageItem.createMany({
      data: [byRule, byHand].map((line) => ({
        packageId: pkg.id,
        orderItemId: line.id,
        quantity: 1,
      })),
    });
    await db.shippingLabel.updateMany({
      where: { packageId: pkg.id },
      data: { trackingNumber: "9400111" },
    });
    await db.order.update({
      where: { id: built.order.id },
      data: { wooOrderId: woo.id, wooPushStatus: "PENDING" },
    });
    await db.note.create({
      data: { orderId: built.order.id, content: "Thanks!", visibility: "CUSTOMER" },
    });

    await expect(pushToWoo(db, store, { orderId: built.order.id })).resolves.toEqual({
      outcome: "succeeded",
    });

    const writes = store.calls.filter(
      (c) => c.method.startsWith("add") || c.method === "completeOrder",
    );
    expect(writes.map((c) => c.method)).toContain("completeOrder");
    for (const write of writes) {
      const text = JSON.stringify(write.args);
      for (const insertWord of ["SOAP-S", "SOAP-H", "Soap", "soap", "Goodwill"]) {
        expect(text, `${write.method} names an insert`).not.toContain(insertWord);
      }
    }
    const after = await store.getOrder(woo.id);
    expect(after?.line_items).toEqual(before?.line_items);
    expect(after?.total).toBe(before?.total);
  });
});
