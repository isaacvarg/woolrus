import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { reportIssue, updateIssue } from "../exceptions/issues";
import { voidItem } from "../exceptions/voids";
import { createTextNote } from "../notes/service";
import { buildCustoms, customsLines, customsOrderItemInclude } from "../shipping/customs";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";
import { toOrderDetails } from "../workflow/detail";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { resolveLines, splitPackPrice } from "./resolve";

// SPEC-kits "Resolution", "The floor-line rule", "Customs, prices and weights", "Lots", "History"
// (ticket #301).

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
});

const poll = async () => {
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  expect(result).toMatchObject({ status: "SUCCEEDED", failed: 0 });
};

/** A kit straight in the database: `source` → each component × quantity. */
async function kit(
  name: string,
  sourceProductId: string | null,
  components: { productId: string; variationId?: string | null; quantity: number }[],
) {
  return db.kit.create({
    data: {
      name,
      sourceProductId,
      components: {
        create: components.map((c, position) => ({
          productId: c.productId,
          variationId: c.variationId ?? null,
          quantity: c.quantity,
          position,
        })),
      },
    },
  });
}

/** The store's 4-pack and gallon (SPEC-kits "Objective"), synced as products. */
async function storePack({ withKit = true } = {}) {
  const wooPack = store.addProduct({
    name: "Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons",
    sku: "BASE1548F",
    price: "219.96",
    weight: "38",
  });
  const wooGallon = store.addProduct({
    name: "Luxurious Bath & Shower Gel Base | Gallon",
    sku: "BASE1548G",
    price: "54.99",
    weight: "10",
  });
  await syncProducts(db, store, { now: store.now() });
  const pack = await db.product.findUniqueOrThrow({ where: { wooProductId: wooPack.id } });
  const gallon = await db.product.findUniqueOrThrow({ where: { wooProductId: wooGallon.id } });
  const fourPack = withKit
    ? await kit("4 Pack 8lb Gallons", pack.id, [{ productId: gallon.id, quantity: 4 }])
    : null;
  return { wooPack, pack, gallon, kit: fourPack };
}

async function lines(wooOrderId: number) {
  const order = await db.order.findUniqueOrThrow({ where: { wooOrderId } });
  const items = await db.orderItem.findMany({
    where: { orderId: order.id },
    orderBy: { createdAt: "asc" },
  });
  return { order, items };
}

describe("resolution at import (SC 1, 2)", () => {
  it("stores 2 × the 4-pack as the sold-as line and one gallon line × 8", async () => {
    const { wooPack, pack, gallon, kit: fourPack } = await storePack();
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });

    await poll();

    const { items } = await lines(woo.id);
    expect(items).toHaveLength(2);
    const [soldAs, component] = items;
    expect(soldAs).toMatchObject({
      productId: pack.id,
      sku: "BASE1548F",
      quantity: 2,
      unitPriceCents: 21996,
      kitId: fourPack?.id,
      kitVersion: 1,
      kitResolution: "AUTO",
      soldAsId: null,
    });
    expect(component).toMatchObject({
      soldAsId: soldAs?.id,
      wooLineItemId: null,
      productId: gallon.id,
      name: "Luxurious Bath & Shower Gel Base | Gallon",
      sku: "BASE1548G",
      quantity: 8,
      unitPriceCents: 5499,
      kitId: null,
      metaData: { kitId: fourPack?.id, kitVersion: 1 },
    });
  });

  it("leaves the pack a plain floor line when it has no kit", async () => {
    const { wooPack } = await storePack({ withKit: false });
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });

    await poll();

    const { items } = await lines(woo.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ quantity: 2, kitId: null, kitResolution: null });
  });

  it("doesn't resolve into an archived kit", async () => {
    const { wooPack, kit: fourPack } = await storePack();
    await db.kit.update({ where: { id: fourPack?.id }, data: { archivedAt: new Date() } });
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });

    await poll();

    expect((await lines(woo.id)).items).toHaveLength(1);
  });

  it("matches a variation's kit before its product's", async () => {
    const tee = store.addProduct({
      type: "variable",
      name: "Tee",
      sku: "TEE",
      variations: [{ name: "Tee - 3 Pack", sku: "TEE-3" }],
    });
    const plain = store.addProduct({ name: "Plain tee", sku: "TEE-1" });
    const sticker = store.addProduct({ name: "Sticker", sku: "STK" });
    await syncProducts(db, store, { now: store.now() });
    const [wooVariation] = await store.listVariations(tee.id);
    const product = await db.product.findUniqueOrThrow({ where: { wooProductId: tee.id } });
    const variation = await db.productVariation.findUniqueOrThrow({
      where: { wooVariationId: wooVariation?.id },
    });
    const byId = async (wooProductId: number) =>
      (await db.product.findUniqueOrThrow({ where: { wooProductId } })).id;
    await kit("Any tee", product.id, [{ productId: await byId(sticker.id), quantity: 1 }]);
    await db.kit.create({
      data: {
        name: "Three tees",
        sourceVariationId: variation.id,
        components: {
          create: [{ productId: await byId(plain.id), quantity: 3, position: 0 }],
        },
      },
    });
    const woo = store.addOrder({ lines: [{ product: tee.id, variation: wooVariation?.id }] });

    await poll();

    const { items } = await lines(woo.id);
    expect(items.map((i) => [i.sku, i.quantity])).toEqual([
      ["TEE-3", 1],
      ["TEE-1", 3],
    ]);
  });
});

describe("resolveLines", () => {
  it("writes nothing when re-run on an unchanged order", async () => {
    const { wooPack } = await storePack();
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });
    await poll();
    const { order, items: before } = await lines(woo.id);
    const audits = await db.auditEvent.count({ where: { orderId: order.id } });

    await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));

    expect((await lines(woo.id)).items).toEqual(before);
    expect(await db.auditEvent.count({ where: { orderId: order.id } })).toBe(audits);
  });

  it("writes nothing when re-run on a two-component kit whose lines read back in another order", async () => {
    const { wooPack, pack, gallon } = await storePack({ withKit: false });
    const quart = await db.product.create({
      data: {
        wooProductId: 990_001,
        type: "simple",
        name: "Quart",
        sku: "BASE1548Q",
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await kit("Gallons and a quart", pack.id, [
      { productId: gallon.id, quantity: 4 },
      { productId: quart.id, quantity: 1 },
    ]);
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 1 }] });
    await poll();
    const { order, items } = await lines(woo.id);
    // Lines built in one transaction can share a millisecond, so `createdAt` may not keep the
    // kit's order: here the quart reads back first.
    const quartLine = items.find((i) => i.productId === quart.id);
    await db.orderItem.update({
      where: { id: quartLine?.id },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    const before = (await lines(woo.id)).items;
    const audits = await db.auditEvent.count({ where: { orderId: order.id } });

    await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));

    expect((await lines(woo.id)).items).toEqual(before);
    expect(await db.auditEvent.count({ where: { orderId: order.id } })).toBe(audits);
  });

  it("skips a line marked MANUAL (Ship as sold)", async () => {
    const { wooPack } = await storePack({ withKit: false });
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });
    await poll();
    const { order, items } = await lines(woo.id);
    await db.orderItem.update({
      where: { id: items[0]?.id },
      data: { kitResolution: "MANUAL" },
    });
    const pack = await db.product.findUniqueOrThrow({ where: { wooProductId: wooPack.id } });
    const gallon = await db.product.findFirstOrThrow({ where: { sku: "BASE1548G" } });
    await kit("4 Pack", pack.id, [{ productId: gallon.id, quantity: 4 }]);

    await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));

    expect((await lines(woo.id)).items).toHaveLength(1);
  });

  it("rebuilds the components when the line's quantity changed", async () => {
    const { wooPack } = await storePack();
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });
    await poll();
    const { order, items } = await lines(woo.id);
    await db.orderItem.update({ where: { id: items[0]?.id }, data: { quantity: 3 } });

    await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));

    const after = (await lines(woo.id)).items;
    expect(after.map((i) => i.quantity)).toEqual([3, 12]);
  });
});

/** An order with 2 × the 4-pack, resolved, at `status`. */
async function packOrder(status: "PICKING" | "PACKING" | "QA" = "PICKING") {
  const built = await createOrder(db, {
    status,
    lines: [
      {
        name: "4 Pack",
        sku: "BASE1548F",
        quantity: 2,
        pickStatus: "PENDING",
        unitPriceCents: 21996,
      },
    ],
  });
  const packLine = built.items[0];
  const gallon = await db.product.create({
    data: {
      wooProductId: 900_001,
      type: "simple",
      name: "Gallon",
      sku: "BASE1548G",
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  if (!packLine?.productId) throw new Error("the factory gives the line a product");
  await kit("4 Pack", packLine.productId, [{ productId: gallon.id, quantity: 4 }]);
  await db.$transaction((tx) => resolveLines(tx, built.order.id, { now: new Date() }));
  const component = await db.orderItem.findFirstOrThrow({ where: { soldAsId: packLine.id } });
  return { order: built.order, packLine, component, gallon };
}

const snapshotOf = (orderId: string) => db.$transaction((tx) => loadGateSnapshot(tx, orderId));

describe("the floor-line rule (SC 3)", () => {
  it("picked gate: requires the gallons, not the pack", async () => {
    const { order, component } = await packOrder();

    expect(evaluateGate("picked", await snapshotOf(order.id))).toEqual([
      { messageKey: "errors.workflow.gate.lineNotPicked", params: { line: "Gallon" } },
    ]);

    await db.orderItem.update({
      where: { id: component.id },
      data: { pickStatus: "PICKED", pickedQuantity: 8 },
    });
    expect(evaluateGate("picked", await snapshotOf(order.id))).toEqual([]);
  });

  it("packed gate: requires the gallons packed, not the pack", async () => {
    const { order, component } = await packOrder("PACKING");
    await db.orderItem.update({
      where: { id: component.id },
      data: { pickStatus: "PICKED", pickedQuantity: 8 },
    });

    const unmet = evaluateGate("packed", await snapshotOf(order.id));

    expect(unmet).toContainEqual({
      messageKey: "errors.workflow.gate.lineUnderPacked",
      params: { line: "Gallon", packed: 0, expected: 8 },
    });
    expect(unmet.filter((u) => u.params.line === "4 Pack")).toEqual([]);
  });

  it("items-verified gate: requires the gallons verified, not the pack", async () => {
    const { order, component } = await packOrder("QA");
    await db.orderItem.update({
      where: { id: component.id },
      data: { pickStatus: "PICKED", pickedQuantity: 8 },
    });

    expect(evaluateGate("itemsVerified", await snapshotOf(order.id))).toEqual([
      {
        messageKey: "errors.workflow.gate.lineNotVerified",
        params: { line: "Gallon", verified: 0, expected: 8 },
      },
    ]);
  });

  it("counts an order whose components are all voided as all voided", async () => {
    const { order, component } = await packOrder();
    const actor = await createActor(db, ["ADMIN"]);
    await db.itemVoid.create({
      data: {
        orderId: order.id,
        orderItemId: component.id,
        quantity: 8,
        reason: "Damaged",
        stage: "PICKING",
        voidedById: actor.userId,
      },
    });

    expect(evaluateGate("picked", await snapshotOf(order.id))).toContainEqual({
      messageKey: "errors.workflow.allVoided",
      params: {},
    });
    const [detail] = await toOrderDetails(db, [
      await db.order.findUniqueOrThrow({ where: { id: order.id } }),
    ]);
    expect(detail?.allVoided).toBe(true);
  });
});

describe("zone rules see the gallons (SC 1)", () => {
  it("places by the gallons' weight, not the pack's", async () => {
    const heavy = await db.zone.create({
      data: {
        name: "Heavy",
        position: 1,
        stageOrder: "PICK_PACK_QA",
        shippingMode: "CARRIER_LABELS",
      },
    });
    // 2 packs at 38 lb is 76 lb; 8 gallons at 10 lb is 80 lb.
    await db.zoneRule.create({
      data: {
        name: "Over 78 lb",
        position: 0,
        zoneId: heavy.id,
        conditions: [{ type: "orderWeight", minLb: 78 }],
      },
    });
    store.units = { weight: "lbs", dimension: "in" };
    const { wooPack } = await storePack();
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });

    await poll();

    expect((await lines(woo.id)).order.zoneId).toBe(heavy.id);
  });
});

describe("prices and customs (SC 5)", () => {
  it("splits one pack's price by component store price, adding up to the cent", () => {
    // $30.00 over 1 × $10 and 2 × $5: equal shares of $15.00.
    expect(
      splitPackPrice(3000, [
        { quantity: 1, priceCents: 1000 },
        { quantity: 2, priceCents: 500 },
      ]),
    ).toEqual([1500, 750]);
    // $10.01 over 1 × $3 and 1 × $7: the cent left over goes to the first.
    const prices = splitPackPrice(1001, [
      { quantity: 1, priceCents: 300 },
      { quantity: 1, priceCents: 700 },
    ]);
    expect(prices).toEqual([301, 700]);
    expect(prices.reduce((s, p) => s + p, 0)).toBe(1001);
  });

  it("splits evenly when no component has a price", () => {
    expect(
      splitPackPrice(1000, [
        { quantity: 1, priceCents: null },
        { quantity: 3, priceCents: null },
      ]),
    ).toEqual([250, 250]);
  });

  it("declares the gallon at $54.99 with the gallon's HS code and origin, never the pack", async () => {
    const { order, component, gallon } = await packOrder();
    await db.product.update({
      where: { id: gallon.id },
      data: { hsCode: "3401.30", countryOfOrigin: "US", weightOz: 160 },
    });
    const rows = await db.orderItem.findMany({
      where: { orderId: order.id },
      include: customsOrderItemInclude,
      orderBy: { createdAt: "asc" },
    });

    const result = buildCustoms(
      customsLines(rows.map((orderItem) => ({ quantity: orderItem.quantity, orderItem }))),
    );

    expect(component.productId).toBe(gallon.id);
    expect(result).toEqual({
      complete: true,
      customs: expect.objectContaining({
        items: [
          expect.objectContaining({
            sku: "BASE1548G",
            quantity: 8,
            valueCents: 43992,
            hsCode: "3401.30",
            countryOfOrigin: "US",
            weightOz: 1280,
          }),
        ],
      }),
    });
  });
});

describe("lots (SC 10)", () => {
  it("decides the gallon's lot on the gallon's product, though the pack isn't linked", async () => {
    const { order, gallon } = await packOrder();
    await db.product.update({
      where: { id: gallon.id },
      data: { lumexiaItemId: "lx-gallon", lotOverride: true },
    });

    const snap = await snapshotOf(order.id);

    expect(snap.lines.map((l) => [l.name, l.floor, l.needsLot])).toEqual([
      ["4 Pack", false, false],
      ["Gallon", true, true],
    ]);
  });
});

describe("history (SC 13)", () => {
  it("shows the resolution at import, by the store sync", async () => {
    const { wooPack } = await storePack();
    const woo = store.addOrder({ lines: [{ product: wooPack.id, quantity: 2 }] });
    await poll();
    const { order } = await lines(woo.id);
    const admin = await createActor(db, ["ADMIN"]);

    const { entries } = await fullActivity(db, admin, { id: order.id });

    expect(entries.find((e) => e.action === "orderItem.kitResolve")).toMatchObject({
      category: "store",
      params: {
        resolved: "kit",
        quantity: 2,
        kit: "4 Pack 8lb Gallons",
        components: "8 × Luxurious Bath & Shower Gel Base | Gallon",
      },
    });
  });
});

describe("a sold-as line can't be voided, noted or reported on", () => {
  const refused = { messageKey: "errors.kits.soldAsLine" };

  it("refuses a void on the pack, and allows one on its gallons", async () => {
    const { order, packLine, component } = await packOrder();
    const admin = await createActor(db, ["ADMIN"]);
    const input = { orderId: order.id, quantity: 1, reason: "Damaged" };

    await expect(voidItem(db, admin, { ...input, orderItemId: packLine.id })).rejects.toMatchObject(
      refused,
    );
    await expect(
      voidItem(db, admin, { ...input, orderItemId: component.id }),
    ).resolves.toBeDefined();
  });

  it("refuses a note on the pack, and allows one on its gallons", async () => {
    const { order, packLine, component } = await packOrder();
    const picker = await createActor(db, ["PICKER"]);
    const note = (orderItemId: string) =>
      db.$transaction((tx) =>
        createTextNote(tx, picker, { orderId: order.id, orderItemId, content: "Dented" }),
      );

    await expect(note(packLine.id)).rejects.toMatchObject(refused);
    await expect(note(component.id)).resolves.toBeDefined();
  });

  it("refuses an issue on the pack, reported or moved there", async () => {
    const { order, packLine, component } = await packOrder();
    const admin = await createActor(db, ["ADMIN"]);
    const base = {
      orderId: order.id,
      type: "PACKAGING_DAMAGE",
      severity: "MAJOR",
      description: "Crushed",
    } as const;

    await expect(
      reportIssue(db, admin, { ...base, orderItemId: packLine.id }),
    ).rejects.toMatchObject(refused);
    const issue = await reportIssue(db, admin, { ...base, orderItemId: component.id });
    await expect(
      updateIssue(db, admin, { issueId: issue.id, orderItemId: packLine.id }),
    ).rejects.toMatchObject(refused);
  });
});
