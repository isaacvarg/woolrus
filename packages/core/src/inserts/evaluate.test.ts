import type { Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { ExternalChangeSummary } from "../sync/apply";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { chanceDraw, drawsChance, evaluateInserts } from "./evaluate";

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

// Steps 1–5 of SPEC-inserts "Evaluation" beyond conditions (ticket #326).
describe("first order only", () => {
  const billing = (email: string | null) => ({
    first_name: "Test",
    last_name: "Customer",
    address_1: "1 Main St",
    city: "Austin",
    state: "TX",
    postcode: "78701",
    country: "US",
    email,
  });

  it("adds to a customer's first order, not to a later one with the same email in any case", async () => {
    const shirt = await product("Flyer", "FLYER");
    const first = await rule("Welcome", { productId: shirt.id, firstOrderOnly: true });

    const one = await importOrder({ billing: billing("Ana@Example.test") });
    const two = await importOrder({ billing: billing("ana@example.TEST") });
    const other = await importOrder({ billing: billing("bo@example.test") });

    expect(one.decisions).toEqual([
      expect.objectContaining({ ruleId: first.id, outcome: "ADDED" }),
    ]);
    expect(two.decisions).toEqual([expect.objectContaining({ outcome: "NOT_MATCHED" })]);
    expect(other.decisions).toEqual([expect.objectContaining({ outcome: "ADDED" })]);
  });

  it("counts only orders created before this one, so a re-run of the first order still adds", async () => {
    const flyer = await product("Flyer", "FLYER");
    const one = await importOrder({ billing: billing("ana@example.test") });
    await importOrder({ billing: billing("ana@example.test") });
    await rule("Welcome", { productId: flyer.id, firstOrderOnly: true });

    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, one.order.id, { now: store.now() }),
    );

    expect(decided).toEqual([expect.objectContaining({ outcome: "ADDED" })]);
  });

  it.each([
    ["no email", null],
    ["a blank email", ""],
  ])("never matches an order with %s", async (_, email) => {
    const flyer = await product("Flyer", "FLYER");
    await rule("Welcome", { productId: flyer.id, firstOrderOnly: true });

    const { order, decisions } = await importOrder({ billing: billing(email) });

    expect(order.customerEmail ?? "").toBe("");
    expect(decisions).toEqual([expect.objectContaining({ outcome: "NOT_MATCHED" })]);
  });
});

describe("don't combine", () => {
  it("an exclusive rule added first stops a later rule", async () => {
    const [a, b] = [await product("Flyer", "FLYER"), await product("Sticker", "STICKER")];
    const alone = await rule("Alone", { productId: a.id, exclusive: true });
    const later = await rule("Later", { productId: b.id });

    const { items, decisions } = await importOrder();

    expect(inserted(items).map((i) => i.insertRuleId)).toEqual([alone.id]);
    expect(decisions.find((d) => d.ruleId === later.id)?.outcome).toBe("EXCLUSIVE");
  });

  it("an exclusive rule after another added rule records EXCLUSIVE", async () => {
    const [a, b] = [await product("Flyer", "FLYER"), await product("Sticker", "STICKER")];
    const first = await rule("First", { productId: a.id });
    const alone = await rule("Alone", { productId: b.id, exclusive: true });

    const { items, decisions } = await importOrder();

    expect(inserted(items).map((i) => i.insertRuleId)).toEqual([first.id]);
    expect(decisions.find((d) => d.ruleId === alone.id)?.outcome).toBe("EXCLUSIVE");
  });

  it("an exclusive rule that wasn't added stops nothing, and inserts added on an earlier run count", async () => {
    const [a, b, c] = [
      await product("Flyer", "FLYER"),
      await product("Sticker", "STICKER"),
      await product("Card", "CARD"),
    ];
    await rule("Alone but unmatched", {
      productId: a.id,
      exclusive: true,
      conditions: [{ type: "orderTotal", minCents: 100_000_000 }],
    });
    const plain = await rule("Plain", { productId: b.id });
    const { order, decisions } = await importOrder();
    expect(decisions.find((d) => d.ruleId === plain.id)?.outcome).toBe("ADDED");

    const later = await rule("Later alone", { productId: c.id, exclusive: true });
    const decided = await db.$transaction((tx) =>
      evaluateInserts(tx, order.id, { now: store.now() }),
    );
    expect(decided).toEqual([expect.objectContaining({ ruleId: later.id, outcome: "EXCLUSIVE" })]);
  });
});

describe("chance", () => {
  it("adds about the rule's share of orders: 7–13 % of 1 000 at 10 %", () => {
    const ruleId = "0192f0a0-0000-7000-8000-000000000000";
    const hits = Array.from({ length: 1000 }, (_, i) =>
      drawsChance(`0192f0a0-${String(i).padStart(4, "0")}-7000-8000-000000000001`, ruleId, 10),
    ).filter(Boolean).length;
    expect(hits).toBeGreaterThanOrEqual(70);
    expect(hits).toBeLessThanOrEqual(130);
  });

  it("draws the same for the same order and rule, and always picks at 100 %", () => {
    const draw = chanceDraw("order-a", "rule-a");
    expect(chanceDraw("order-a", "rule-a")).toBe(draw);
    expect(draw).toBeGreaterThanOrEqual(0);
    expect(draw).toBeLessThan(100);
    expect(chanceDraw("order-b", "rule-a")).not.toBe(draw);
    expect(drawsChance("order-a", "rule-a", 100)).toBe(true);
  });

  it("records CHANCE on a miss and decides the same way when evaluated again", async () => {
    const flyer = await product("Flyer", "FLYER");
    const { order } = await importOrder();
    // A rule whose draw for this order is at least 1, so a chance just below it misses.
    let r = await rule("Sometimes", { productId: flyer.id, enabled: false });
    while (chanceDraw(order.id, r.id) < 1) {
      r = await rule(`Sometimes ${position}`, { productId: flyer.id, enabled: false });
    }
    const miss = Math.floor(chanceDraw(order.id, r.id));
    await db.insertRule.update({
      where: { id: r.id },
      data: { enabled: true, chancePercent: miss },
    });

    const evaluate = () =>
      db.$transaction((tx) => evaluateInserts(tx, order.id, { ruleIds: [r.id], now: store.now() }));
    expect(await evaluate()).toEqual([expect.objectContaining({ outcome: "CHANCE" })]);
    await db.insertDecision.deleteMany({ where: { orderId: order.id } });
    expect(await evaluate()).toEqual([expect.objectContaining({ outcome: "CHANCE" })]);

    await db.insertDecision.deleteMany({ where: { orderId: order.id } });
    await db.insertRule.update({ where: { id: r.id }, data: { chancePercent: miss + 1 } });
    expect(await evaluate()).toEqual([expect.objectContaining({ outcome: "ADDED" })]);
  });
});

describe("only while in stock", () => {
  it("records OUT_OF_STOCK when the product's synced stock is 0, and adds when it's unknown", async () => {
    const [empty, unknown] = [await product("Flyer", "FLYER"), await product("Card", "CARD")];
    await db.product.update({ where: { id: empty.id }, data: { stockQuantity: 0 } });
    const out = await rule("Out", { productId: empty.id, onlyInStock: true });
    const fine = await rule("Unknown", { productId: unknown.id, onlyInStock: true });

    const { decisions } = await importOrder();

    expect(decisions.find((d) => d.ruleId === out.id)?.outcome).toBe("OUT_OF_STOCK");
    expect(decisions.find((d) => d.ruleId === fine.id)?.outcome).toBe("ADDED");
  });

  it("checks every component of a kit insert", async () => {
    const kit = await autumnPack();
    await rule("Autumn samples", { kitId: kit.id, onlyInStock: true });
    await db.product.updateMany({ where: { sku: "SAMPLE3" }, data: { stockQuantity: 0 } });

    const { decisions } = await importOrder();

    expect(decisions).toEqual([expect.objectContaining({ outcome: "OUT_OF_STOCK" })]);
  });

  it("ignores stock without the flag", async () => {
    const empty = await product("Flyer", "FLYER");
    await db.product.update({ where: { id: empty.id }, data: { stockQuantity: 0 } });
    await rule("Any", { productId: empty.id });

    const { decisions } = await importOrder();

    expect(decisions).toEqual([expect.objectContaining({ outcome: "ADDED" })]);
  });
});

describe("caps", () => {
  const HOUR = 60 * 60 * 1000;
  async function orders(n: number) {
    const out = [];
    for (let i = 0; i < n; i++) out.push((await importOrder()).order);
    return out;
  }
  const evaluateAt = (order: { id: string } | undefined, ruleId: string, now: Date) => {
    if (!order) throw new Error("no order");
    return db.$transaction((tx) => evaluateInserts(tx, order.id, { ruleIds: [ruleId], now }));
  };

  it("at most 2 per 24 hours: the third in the window records CAP, one 25 hours later is added", async () => {
    const [a, b, c, d] = await orders(4);
    const flyer = await product("Flyer", "FLYER");
    const capped = await rule("Two a day", { productId: flyer.id, maxPer24h: 2 });
    const t0 = new Date("2026-10-10T12:00:00Z");

    expect((await evaluateAt(a, capped.id, t0))[0]?.outcome).toBe("ADDED");
    expect((await evaluateAt(b, capped.id, new Date(t0.getTime() + HOUR)))[0]?.outcome).toBe(
      "ADDED",
    );
    expect(await evaluateAt(c, capped.id, new Date(t0.getTime() + 2 * HOUR))).toEqual([
      expect.objectContaining({ outcome: "CAP", cap: "per24h", orderItemId: null }),
    ]);
    expect((await evaluateAt(d, capped.id, new Date(t0.getTime() + 25 * HOUR)))[0]).toEqual(
      expect.objectContaining({ outcome: "ADDED", cap: null }),
    );
    const stored = await db.insertDecision.findUniqueOrThrow({
      where: { orderId_ruleId: { orderId: c?.id ?? "", ruleId: capped.id } },
    });
    expect(stored).toMatchObject({ outcome: "CAP", cap: "per24h" });
  });

  it("records which cap was reached: 7 days, then total", async () => {
    const [a, b, c] = await orders(3);
    const flyer = await product("Flyer", "FLYER");
    const weekly = await rule("One a week", { productId: flyer.id, maxPer7d: 1, maxTotal: 5 });
    const once = await rule("Once ever", { productId: flyer.id, maxPer24h: 5, maxTotal: 1 });
    const t0 = new Date("2026-10-10T12:00:00Z");

    await evaluateAt(a, weekly.id, t0);
    expect(
      (await evaluateAt(b, weekly.id, new Date(t0.getTime() + 6 * 24 * HOUR)))[0],
    ).toMatchObject({ outcome: "CAP", cap: "per7d" });
    await evaluateAt(a, once.id, t0);
    expect(
      (await evaluateAt(c, once.id, new Date(t0.getTime() + 30 * 24 * HOUR)))[0],
    ).toMatchObject({ outcome: "CAP", cap: "total" });
  });

  it("two imports racing for the last slot add exactly one", async () => {
    const [a, b, c] = await orders(3);
    const flyer = await product("Flyer", "FLYER");
    const capped = await rule("Last one", { productId: flyer.id, maxTotal: 2 });
    const now = store.now();
    await evaluateAt(a, capped.id, now);

    const raced = await Promise.all([b, c].map((o) => evaluateAt(o, capped.id, now)));

    expect(
      raced
        .flat()
        .map((d) => d.outcome)
        .sort(),
    ).toEqual(["ADDED", "CAP"]);
    expect(await db.insertDecision.count({ where: { ruleId: capped.id, outcome: "ADDED" } })).toBe(
      2,
    );
  });
});
