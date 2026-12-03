import type { Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { ExternalChangeSummary } from "../sync/apply";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { evaluateInserts } from "./evaluate";

// SPEC-inserts "Evaluation" steps 1 and 6, "Conditions", "History" (ticket #325). Orders come in
// through the real import, so evaluation runs where it runs in production: after kit resolution and
// zone placement, in the import transaction.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
let shirtWooId: number;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
  shirtWooId = store.addProduct({ name: "Shirt", sku: "SHIRT", price: "20.00" }).id;
  await syncProducts(db, store, { now: store.now() });
});

const poll = async () => {
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  expect(result).toMatchObject({ status: "SUCCEEDED", failed: 0 });
};

let wooId = 7000;
async function product(name: string, sku: string, weightOz = 4) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      priceCents: 500,
      weightOz,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

/** The Woolrus-only Autumn sample pack: five 4 oz samples (SPEC-inserts user story 1). */
async function autumnPack() {
  const samples = await Promise.all(
    ["Cinnamon", "Pumpkin", "Apple", "Maple", "Clove"].map((scent, i) =>
      product(`${scent} 4 oz sample`, `SAMPLE${i}`),
    ),
  );
  return db.kit.create({
    data: {
      name: "Autumn sample pack",
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
}

let position = 0;
function rule(name: string, data: Partial<Prisma.InsertRuleUncheckedCreateInput>) {
  return db.insertRule.create({ data: { name, position: position++, ...data } });
}

async function importOrder(fields: Record<string, unknown> = {}) {
  const woo = store.addOrder({ lines: [{ product: shirtWooId, quantity: 1 }], ...fields });
  await poll();
  const order = await db.order.findUniqueOrThrow({ where: { wooOrderId: woo.id } });
  const items = await db.orderItem.findMany({
    where: { orderId: order.id },
    orderBy: { createdAt: "asc" },
  });
  const decisions = await db.insertDecision.findMany({ where: { orderId: order.id } });
  return { woo, order, items, decisions };
}

const inserted = <T extends { insertRuleId: string | null }>(items: T[]) =>
  items.filter((i) => i.insertRuleId !== null);

describe("a kit rule on every order (SC 1)", () => {
  it("adds the Autumn sample pack at $0 with its five samples, and records ADDED", async () => {
    const kit = await autumnPack();
    const autumn = await rule("Autumn samples", { kitId: kit.id });

    const { items, decisions } = await importOrder();

    const [soldAs, ...rest] = inserted(items);
    expect(rest).toEqual([]);
    expect(soldAs).toMatchObject({
      name: "Autumn sample pack",
      quantity: 1,
      unitPriceCents: 0,
      wooLineItemId: null,
      soldAsId: null,
      kitId: kit.id,
      kitVersion: 1,
      insertRuleId: autumn.id,
    });
    const components = items.filter((i) => i.soldAsId === soldAs?.id);
    expect(components.map((c) => [c.sku, c.quantity, c.unitPriceCents])).toEqual(
      [0, 1, 2, 3, 4].map((i) => [`SAMPLE${i}`, 1, 0]),
    );
    expect(decisions).toEqual([
      expect.objectContaining({ ruleId: autumn.id, outcome: "ADDED", orderItemId: soldAs?.id }),
    ]);
  });

  it("multiplies the kit's components by the rule's quantity", async () => {
    const kit = await autumnPack();
    await rule("Two packs", { kitId: kit.id, quantity: 2 });

    const { items } = await importOrder();

    const soldAs = inserted(items)[0];
    expect(soldAs?.quantity).toBe(2);
    expect(items.filter((i) => i.soldAsId === soldAs?.id).map((c) => c.quantity)).toEqual([
      2, 2, 2, 2, 2,
    ]);
  });

  it.each([
    ["not started", { startsAt: new Date("2026-11-01T00:00:00Z") }],
    ["over", { endsAt: new Date("2026-09-30T23:59:59Z") }],
  ])("adds nothing and records nothing when the window is %s", async (_, window) => {
    const kit = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id, ...window });

    const { items, decisions } = await importOrder();

    expect(inserted(items)).toEqual([]);
    expect(decisions).toEqual([]);
  });

  it("adds inside the window, both ends inclusive", async () => {
    const kit = await autumnPack();
    const { order } = await importOrder();
    const at = new Date("2026-10-15T12:00:00Z");
    const starts = await rule("Starts now", { kitId: kit.id, startsAt: at });
    const ends = await rule("Ends now", { kitId: kit.id, endsAt: at });

    const decided = await db.$transaction((tx) => evaluateInserts(tx, order.id, { now: at }));

    expect(decided.map((d) => [d.ruleId, d.outcome])).toEqual([
      [starts.id, "ADDED"],
      [ends.id, "ADDED"],
    ]);
  });

  it("ignores disabled and archived rules", async () => {
    const kit = await autumnPack();
    await rule("Off", { kitId: kit.id, enabled: false });
    await rule("Gone", { kitId: kit.id, archivedAt: new Date() });

    const { items, decisions } = await importOrder();

    expect(inserted(items)).toEqual([]);
    expect(decisions).toEqual([]);
  });
});

describe("a product rule (SC 1)", () => {
  it("adds one inserted floor line at $0", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    const welcome = await rule("Welcome flyer", { productId: flyer.id });

    const { items, decisions } = await importOrder();

    expect(inserted(items)).toEqual([
      expect.objectContaining({
        productId: flyer.id,
        name: "Welcome flyer",
        sku: "FLYER",
        quantity: 1,
        unitPriceCents: 0,
        wooLineItemId: null,
        soldAsId: null,
        kitId: null,
      }),
    ]);
    expect(decisions).toEqual([
      expect.objectContaining({
        ruleId: welcome.id,
        outcome: "ADDED",
        orderItemId: expect.any(String),
      }),
    ]);
  });

  it("adds a variation with its own name, SKU and attributes", async () => {
    const tee = await product("Tee", "TEE");
    const small = await db.productVariation.create({
      data: {
        productId: tee.id,
        wooVariationId: wooId++,
        name: "Tee - Small",
        sku: "TEE-S",
        attributes: [{ name: "Size", option: "Small" }],
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await rule("Small tee", { productId: tee.id, variationId: small.id });

    const [line] = inserted((await importOrder()).items);

    expect(line).toMatchObject({
      productId: tee.id,
      variationId: small.id,
      name: "Tee - Small",
      sku: "TEE-S",
      attributes: [{ name: "Size", option: "Small" }],
    });
  });

  it("records NOT_MATCHED for a rule whose conditions don't hold", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    const big = await rule("Big orders", {
      productId: flyer.id,
      conditions: [{ type: "orderTotal", minCents: 100_000 }],
    });

    const { items, decisions } = await importOrder();

    expect(inserted(items)).toEqual([]);
    expect(decisions).toEqual([
      expect.objectContaining({ ruleId: big.id, outcome: "NOT_MATCHED", orderItemId: null }),
    ]);
  });
});

describe("conditions (SC 4)", () => {
  async function decide(conditions: Prisma.InputJsonValue, fields: Record<string, unknown> = {}) {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Rule", { productId: flyer.id, conditions });
    return (await importOrder(fields)).decisions[0]?.outcome;
  }
  const canada = {
    shipping: {
      first_name: "A",
      last_name: "B",
      company: "",
      address_1: "1 Rue",
      address_2: "",
      city: "Montréal",
      state: "QC",
      postcode: "H2X 1Y4",
      country: "CA",
      phone: "",
    },
  };

  it.each([
    ["line item SKU", [{ type: "lineItem", match: "sku", value: "SHIRT" }], {}, "ADDED"],
    ["line item SKU", [{ type: "lineItem", match: "sku", value: "NOPE" }], {}, "NOT_MATCHED"],
    ["shipping method", [{ type: "shippingMethod", contains: "flat" }], {}, "ADDED"],
    ["order total", [{ type: "orderTotal", minCents: 2000 }], {}, "ADDED"],
    ["order total", [{ type: "orderTotal", minCents: 0, maxCents: 100 }], {}, "NOT_MATCHED"],
    [
      "ship-to country",
      [{ type: "shipToCountry", countries: ["CA"], not: false }],
      canada,
      "ADDED",
    ],
    [
      "ship-to country",
      [{ type: "shipToCountry", countries: ["CA"], not: false }],
      {},
      "NOT_MATCHED",
    ],
    ["not freight", [{ type: "zone", freightMode: false, not: false }], {}, "ADDED"],
    ["freight", [{ type: "zone", freightMode: true, not: false }], {}, "NOT_MATCHED"],
    ["item quantity", [{ type: "itemQuantity", min: 2 }], {}, "NOT_MATCHED"],
  ])("%s: %j → %s", async (_, conditions, fields, outcome) => {
    expect(await decide(conditions, fields)).toBe(outcome);
  });

  it("all conditions must hold", async () => {
    expect(
      await decide([
        { type: "lineItem", match: "sku", value: "SHIRT" },
        { type: "orderTotal", minCents: 100_000 },
      ]),
    ).toBe("NOT_MATCHED");
  });

  it("matches the order's zone by id", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    const { order } = await importOrder();
    const inZone = await rule("In zone", {
      productId: flyer.id,
      conditions: [{ type: "zone", zoneIds: [order.zoneId], not: false }],
    });
    const notInZone = await rule("Not in zone", {
      productId: flyer.id,
      conditions: [{ type: "zone", zoneIds: [order.zoneId], not: true }],
    });

    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, order.id, { now: store.now() }),
    );

    expect(decided.map((d) => [d.ruleId, d.outcome])).toEqual([
      [inZone.id, "ADDED"],
      [notInZone.id, "NOT_MATCHED"],
    ]);
  });

  it("matches a pick group as the Pending queue sorts the order", async () => {
    const shirts = await db.pickGroup.create({
      data: { name: "Shirts", position: 0, filters: [{ type: "skuContains", value: "SHIRT" }] },
    });
    const candles = await db.pickGroup.create({
      data: { name: "Candles", position: 1, filters: [{ type: "nameContains", value: "Candle" }] },
    });
    const flyer = await product("Welcome flyer", "FLYER", 1);
    const inShirts = await rule("Shirts", {
      productId: flyer.id,
      conditions: [{ type: "pickGroup", pickGroupId: shirts.id }],
    });
    const inCandles = await rule("Candles", {
      productId: flyer.id,
      conditions: [{ type: "pickGroup", pickGroupId: candles.id }],
    });

    const { decisions } = await importOrder();

    const outcome = (id: string) => decisions.find((d) => d.ruleId === id)?.outcome;
    expect(outcome(inShirts.id)).toBe("ADDED");
    expect(outcome(inCandles.id)).toBe("NOT_MATCHED");
  });

  it("reads the order before any insert is added: one insert can't make another rule match", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Flyer", { productId: flyer.id });
    const sticker = await product("Sticker", "STICKER", 1);
    const second = await rule("With a flyer", {
      productId: sticker.id,
      conditions: [{ type: "lineItem", match: "sku", value: "FLYER" }],
    });
    const third = await rule("Two items", {
      productId: sticker.id,
      conditions: [{ type: "itemQuantity", min: 2 }],
    });

    const { items, decisions } = await importOrder();

    expect(inserted(items).map((i) => i.sku)).toEqual(["FLYER"]);
    expect(decisions.find((d) => d.ruleId === second.id)?.outcome).toBe("NOT_MATCHED");
    expect(decisions.find((d) => d.ruleId === third.id)?.outcome).toBe("NOT_MATCHED");
  });

  it("ignores inserted lines already on the order when re-run", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Flyer", { productId: flyer.id });
    const { order } = await importOrder();
    const sticker = await product("Sticker", "STICKER", 1);
    const later = await rule("With a flyer", {
      productId: sticker.id,
      conditions: [{ type: "lineItem", match: "sku", value: "FLYER" }],
    });

    await db.$transaction((tx) => evaluateInserts(tx, order.id, { now: store.now() }));

    const decision = await db.insertDecision.findUniqueOrThrow({
      where: { orderId_ruleId: { orderId: order.id, ruleId: later.id } },
    });
    expect(decision.outcome).toBe("NOT_MATCHED");
  });
});

describe("evaluateInserts", () => {
  it("decides each rule once: a re-run writes nothing", async () => {
    const kit = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });
    const { order, items } = await importOrder();
    const audits = await db.auditEvent.count({ where: { orderId: order.id } });

    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, order.id, { now: store.now() }),
    );

    expect(decided).toEqual([]);
    expect(await db.orderItem.count({ where: { orderId: order.id } })).toBe(items.length);
    expect(await db.auditEvent.count({ where: { orderId: order.id } })).toBe(audits);
  });

  it("evaluates only `ruleIds` when given, in position order", async () => {
    const { order } = await importOrder();
    const flyer = await product("Welcome flyer", "FLYER", 1);
    const a = await rule("A", { productId: flyer.id });
    const b = await rule("B", { productId: flyer.id });

    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, order.id, { ruleIds: [b.id], now: store.now() }),
    );

    expect(decided.map((d) => [d.ruleId, d.outcome])).toEqual([[b.id, "ADDED"]]);
    expect(await db.insertDecision.count({ where: { ruleId: a.id } })).toBe(0);
  });
});

describe("inserted lines on the floor (SC 2)", () => {
  const snapshotOf = (orderId: string) => db.$transaction((tx) => loadGateSnapshot(tx, orderId));

  it("the picked gate requires the samples, not the pack line", async () => {
    const kit = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });
    const { order, items } = await importOrder();
    await db.orderItem.updateMany({
      where: { orderId: order.id, wooLineItemId: { not: null } },
      data: { pickStatus: "PICKED", pickedQuantity: 1 },
    });

    const unmet = evaluateGate("picked", await snapshotOf(order.id));

    expect(unmet.map((u) => u.params.line).sort()).toEqual(
      items
        .filter((i) => i.soldAsId !== null)
        .map((i) => i.name)
        .sort(),
    );
  });

  it("the packed and items-verified gates require an inserted product line", async () => {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Flyer", { productId: flyer.id });
    const { order } = await importOrder();
    await db.order.update({ where: { id: order.id }, data: { status: "QA" } });
    await db.orderItem.updateMany({
      where: { orderId: order.id },
      data: { pickStatus: "PICKED", pickedQuantity: 1 },
    });

    expect(evaluateGate("packed", await snapshotOf(order.id))).toContainEqual({
      messageKey: "errors.workflow.gate.lineUnderPacked",
      params: { line: "Welcome flyer", packed: 0, expected: 1 },
    });
    expect(evaluateGate("itemsVerified", await snapshotOf(order.id))).toContainEqual({
      messageKey: "errors.workflow.gate.lineNotVerified",
      params: { line: "Welcome flyer", verified: 0, expected: 1 },
    });
  });
});

describe("store changes never see inserted lines (SC 11)", () => {
  async function withFlyer(fields: Prisma.OrderUncheckedUpdateInput = {}) {
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Flyer", { productId: flyer.id });
    const { woo, order } = await importOrder();
    await db.order.update({ where: { id: order.id }, data: fields });
    return { woo, orderId: order.id };
  }
  const flyerLine = (orderId: string) =>
    db.orderItem.findFirst({ where: { orderId, insertRuleId: { not: null } } });

  it("an applied store edit keeps the inserted line", async () => {
    const { woo, orderId } = await withFlyer();
    const [line] = woo.lineItems;

    store.editOrder(woo.id, { lines: [{ id: line?.id, product: shirtWooId, quantity: 3 }] });
    await poll();

    expect(await flyerLine(orderId)).toMatchObject({ quantity: 1, sku: "FLYER" });
  });

  it("a flagged change's summary never lists the inserted line", async () => {
    const { woo, orderId } = await withFlyer({ status: "PICKING" });
    const [line] = woo.lineItems;

    store.editOrder(woo.id, { lines: [{ id: line?.id, product: shirtWooId, quantity: 3 }] });
    await poll();

    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    const summary = order.externalChangeSummary as ExternalChangeSummary | null;
    expect(summary?.diff.lines).toEqual({
      added: [],
      removed: [],
      quantity: [{ wooLineItemId: line?.id, name: "Shirt", from: 1, to: 3 }],
    });
    expect(await flyerLine(orderId)).not.toBeNull();
  });
});

describe("history (SC 14)", () => {
  it("shows the insert added and each rule considered", async () => {
    const kit = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id });
    const flyer = await product("Welcome flyer", "FLYER", 1);
    await rule("Big orders", {
      productId: flyer.id,
      conditions: [{ type: "orderTotal", minCents: 100_000 }],
    });
    const { order } = await importOrder();
    const admin = await createActor(db, ["ADMIN"]);

    const { entries } = await fullActivity(db, admin, { id: order.id });

    expect(entries.find((e) => e.action === "orderItem.insertAdd")).toMatchObject({
      category: "store",
      params: {
        rule: "Autumn samples",
        quantity: 1,
        name: "Autumn sample pack",
        components: expect.stringContaining("1 × Cinnamon 4 oz sample"),
      },
    });
    expect(entries.find((e) => e.action === "order.insertDecision")).toMatchObject({
      category: "store",
      params: { rule: "Big orders", outcome: "NOT_MATCHED" },
    });
  });
});
