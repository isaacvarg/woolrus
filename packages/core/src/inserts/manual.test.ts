import type { Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { UserActor } from "../permissions";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";
import { getOrder } from "../workflow/queries";
import { evaluateInserts } from "./evaluate";
import { addInsert, removableInsertLineIds, removeInsert } from "./manual";

// SPEC-inserts "Changing or removing an inserted line", "History" (ticket #328). Orders come in
// through the real import, so a rule's insert is added where it is in production.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
let admin: UserActor;
let shirtWooId: number;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
  admin = await createActor(db, ["ADMIN"]);
  shirtWooId = store.addProduct({ name: "Shirt", sku: "SHIRT", price: "20.00" }).id;
  await syncProducts(db, store, { now: store.now() });
});

let wooId = 7000;
async function product(name: string, sku: string) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      priceCents: 500,
      weightOz: 4,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

/** The Woolrus-only Autumn sample pack: two 4 oz samples. */
async function autumnPack() {
  const samples = await Promise.all(
    ["Cinnamon", "Pumpkin"].map((scent, i) => product(`${scent} 4 oz sample`, `SAMPLE${i}`)),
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

async function importOrder() {
  const woo = store.addOrder({ lines: [{ product: shirtWooId, quantity: 1 }] });
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  expect(result).toMatchObject({ status: "SUCCEEDED", failed: 0 });
  return db.order.findUniqueOrThrow({ where: { wooOrderId: woo.id } });
}

const items = (orderId: string) =>
  db.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });

/** An imported order with the Autumn samples rule's kit insert on it. */
async function withRuleInsert() {
  const kit = await autumnPack();
  const autumn = await rule("Autumn samples", { kitId: kit.id });
  const order = await importOrder();
  const soldAs = (await items(order.id)).find((i) => i.insertRuleId === autumn.id);
  if (!soldAs) throw new Error("expected the rule's insert");
  return { kit, autumn, order, soldAs };
}

const remove = (order: { id: string; version: number }, orderItemId: string, actor = admin) =>
  removeInsert(db, actor, {
    orderId: order.id,
    orderItemId,
    reason: "Customer is allergic",
    expectedVersion: order.version,
  });

describe("orders.removeInsert", () => {
  it("deletes an untouched rule insert and its components, and records REMOVED with actor and reason", async () => {
    const { autumn, order, soldAs } = await withRuleInsert();

    const after = await remove(order, soldAs.id);

    expect(after.version).toBe(order.version + 1);
    expect((await items(order.id)).map((i) => i.name)).toEqual(["Shirt"]);
    expect(await db.insertDecision.findMany({ where: { orderId: order.id } })).toEqual([
      expect.objectContaining({
        ruleId: autumn.id,
        outcome: "REMOVED",
        orderItemId: null,
        actorId: admin.userId,
        reason: "Customer is allergic",
      }),
    ]);
  });

  it("isn't added back by a re-run, the job's run for the rule, or a rule edit", async () => {
    const { autumn, order, soldAs } = await withRuleInsert();
    await remove(order, soldAs.id);

    await db.insertRule.update({ where: { id: autumn.id }, data: { quantity: 2 } });
    const decided = await db.$transaction(async (tx) => [
      ...(await evaluateInserts(tx, order.id, { now: new Date() })),
      ...(await evaluateInserts(tx, order.id, { ruleIds: [autumn.id], now: new Date() })),
    ]);

    expect(decided).toEqual([]);
    expect((await items(order.id)).map((i) => i.name)).toEqual(["Shirt"]);
  });

  it("removes a hand-added insert, which has no decision", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    const order = await importOrder();
    const added = await addInsert(db, admin, {
      orderId: order.id,
      item: { kitId: null, productId: flyer.id, variationId: null },
      quantity: 1,
      customsValueCents: 0,
      reason: "VIP",
      expectedVersion: order.version,
    });
    const line = (await items(order.id)).find((i) => i.insertedById !== null);

    await remove(added, line?.id ?? "");

    expect((await items(order.id)).map((i) => i.name)).toEqual(["Shirt"]);
    expect(await db.insertDecision.count()).toBe(0);
  });

  it("is refused once a component is picked (errors.inserts.lineStarted)", async () => {
    const { order, soldAs } = await withRuleInsert();
    const component = (await items(order.id)).find((i) => i.soldAsId === soldAs.id);
    await db.orderItem.update({
      where: { id: component?.id ?? "" },
      data: { pickStatus: "PICKED", pickedQuantity: 1 },
    });

    await expect(remove(order, soldAs.id)).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.inserts.lineStarted",
    });
    expect(await removableInsertLineIds(db, admin, order.id, new Date())).toEqual([]);
  });

  it("is refused once the order left Pending", async () => {
    const { order, soldAs } = await withRuleInsert();
    const moved = await db.order.update({ where: { id: order.id }, data: { status: "PICKING" } });

    await expect(remove(moved, soldAs.id)).rejects.toMatchObject({
      messageKey: "errors.inserts.lineStarted",
    });
  });

  it("refuses a store line, a component and a stale version", async () => {
    const { order, soldAs } = await withRuleInsert();
    const all = await items(order.id);
    const shirt = all.find((i) => i.wooLineItemId !== null);
    const component = all.find((i) => i.soldAsId === soldAs.id);

    for (const id of [shirt?.id, component?.id]) {
      await expect(remove(order, id ?? "")).rejects.toMatchObject({ kind: "NOT_FOUND" });
    }
    await expect(remove({ ...order, version: order.version - 1 }, soldAs.id)).rejects.toMatchObject(
      { messageKey: "errors.workflow.stale" },
    );
  });

  it("is allowed for an Admin and forbidden for everyone else (insert.manage)", async () => {
    const { order, soldAs } = await withRuleInsert();
    for (const roles of [["SHIPPER"], ["QA"], ["PICKER", "PACKER"]] as const) {
      const actor = await createActor(db, [...roles]);
      await expect(remove(order, soldAs.id, actor)).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await removableInsertLineIds(db, actor, order.id, new Date())).toEqual([]);
    }
    expect(await removableInsertLineIds(db, admin, order.id, new Date())).toEqual([soldAs.id]);
    await expect(remove(order, soldAs.id)).resolves.toMatchObject({ id: order.id });
  });
});

describe("orders.addInsert", () => {
  const add = (
    order: { id: string; version: number },
    item: { kitId?: string; productId?: string },
    actor = admin,
  ) =>
    addInsert(db, actor, {
      orderId: order.id,
      item: { kitId: item.kitId ?? null, productId: item.productId ?? null, variationId: null },
      quantity: 2,
      customsValueCents: 250,
      reason: "VIP customer",
      expectedVersion: order.version,
    });

  it("adds a kit at $0 with its components, recording who added it, its customs value and reason", async () => {
    const kit = await autumnPack();
    const order = await importOrder();

    const after = await add(order, { kitId: kit.id });

    expect(after.version).toBe(order.version + 1);
    const all = await items(order.id);
    const soldAs = all.find((i) => i.insertedById !== null);
    expect(soldAs).toMatchObject({
      name: "Autumn sample pack",
      quantity: 2,
      unitPriceCents: 0,
      kitId: kit.id,
      wooLineItemId: null,
      insertRuleId: null,
      insertedById: admin.userId,
      insertCustomsValueCents: 250,
      insertReason: "VIP customer",
    });
    expect(
      all.filter((i) => i.soldAsId === soldAs?.id).map((c) => [c.quantity, c.unitPriceCents]),
    ).toEqual([
      [2, 0],
      [2, 0],
    ]);
    expect(await db.insertDecision.count()).toBe(0);
  });

  it("ignores rules: adds a product a rule has already added, past its cap and conditions", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    await rule("Flyer once", {
      productId: flyer.id,
      maxTotal: 1,
      conditions: [{ type: "orderTotal", minCents: 0, maxCents: 1 }],
    });
    const order = await importOrder();

    await add(order, { productId: flyer.id });

    expect((await items(order.id)).filter((i) => i.productId === flyer.id)).toEqual([
      expect.objectContaining({ quantity: 2, insertedById: admin.userId, insertRuleId: null }),
    ]);
  });

  it("is shown on the order line with who added it and why", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    const order = await importOrder();
    await add(order, { productId: flyer.id });

    const view = await getOrder(db, admin, { id: order.id });

    expect(view.lines.find((l) => l.name === "Welcome flyer")?.insert).toEqual({
      ruleId: null,
      ruleName: null,
      insertedBy: { id: admin.userId, name: "Test User" },
      reason: "VIP customer",
    });
    expect(view.removableInsertLineIds).toHaveLength(1);
    expect(view.canAddInsert).toBe(true);
    const shipper = await createActor(db, ["SHIPPER"]);
    expect((await getOrder(db, shipper, { id: order.id })).canAddInsert).toBe(false);
  });

  it("is refused on a non-Pending order", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    const order = await importOrder();
    const moved = await db.order.update({ where: { id: order.id }, data: { status: "PICKING" } });

    expect((await getOrder(db, admin, { id: order.id })).canAddInsert).toBe(false);
    await expect(add(moved, { productId: flyer.id })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.inserts.notPending",
    });
  });

  it("refuses an archived kit and a missing product", async () => {
    const kit = await autumnPack();
    await db.kit.update({ where: { id: kit.id }, data: { archivedAt: new Date() } });
    const order = await importOrder();

    await expect(add(order, { kitId: kit.id })).rejects.toMatchObject({
      messageKey: "errors.inserts.kitArchived",
    });
    await expect(add(order, { productId: crypto.randomUUID() })).rejects.toMatchObject({
      messageKey: "errors.inserts.itemNotFound",
    });
  });

  it("is allowed for an Admin and forbidden for everyone else (insert.manage)", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    const order = await importOrder();
    for (const roles of [["SHIPPER"], ["QA"], ["PICKER", "PACKER"]] as const) {
      const actor = await createActor(db, [...roles]);
      await expect(add(order, { productId: flyer.id }, actor)).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
    }
    await expect(add(order, { productId: flyer.id })).resolves.toMatchObject({ id: order.id });
  });
});

describe("history", () => {
  it("shows the add and the remove with the actor and reason", async () => {
    const flyer = await product("Welcome flyer", "FLYER");
    const order = await importOrder();
    const added = await addInsert(db, admin, {
      orderId: order.id,
      item: { kitId: null, productId: flyer.id, variationId: null },
      quantity: 1,
      customsValueCents: 100,
      reason: "VIP customer",
      expectedVersion: order.version,
    });
    const line = (await items(order.id)).find((i) => i.insertedById !== null);
    await remove(added, line?.id ?? "");

    const { entries } = await fullActivity(db, admin, { id: order.id });

    const actor = { id: admin.userId, name: "Test User" };
    expect(entries.find((e) => e.action === "orderItem.insertAdd")).toMatchObject({
      actor,
      params: { by: "person", kind: "product", quantity: 1, name: "Welcome flyer" },
      details: expect.objectContaining({
        after: expect.objectContaining({ reason: "VIP customer" }),
      }),
    });
    expect(entries.find((e) => e.action === "orderItem.insertRemove")).toMatchObject({
      actor,
      params: { quantity: 1, name: "Welcome flyer", reason: "Customer is allergic" },
    });
  });
});
