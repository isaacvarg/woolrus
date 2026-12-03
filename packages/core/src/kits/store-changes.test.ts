import type { Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { UserActor } from "../permissions";
import type { ExternalChangeSummary } from "../sync/apply";
import { syncOrders } from "../sync/orders";
import { syncProducts } from "../sync/products";
import { applyExternalChange } from "../sync/review";
import { resolvableLineIds } from "./resolvable";

// SPEC-kits "Store changes (amends `store-sync`)" and "Which lines can change" (ticket #302, SC 8, 9).
// Orders go through the real import: import 2 × the 4-pack (line 1) and a plain line (line 2), work
// it on the floor, edit it in the store, poll.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
let admin: UserActor;
let packWooId: number;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
  admin = await createActor(db, ["ADMIN"]);
  const wooPack = store.addProduct({
    name: "4 Pack 8lb Gallons",
    sku: "BASE1548F",
    price: "219.96",
  });
  const wooGallon = store.addProduct({ name: "Gallon", sku: "BASE1548G", price: "54.99" });
  await syncProducts(db, store, { now: store.now() });
  const pack = await db.product.findUniqueOrThrow({ where: { wooProductId: wooPack.id } });
  const gallon = await db.product.findUniqueOrThrow({ where: { wooProductId: wooGallon.id } });
  await db.kit.create({
    data: {
      name: "4 Pack 8lb Gallons",
      sourceProductId: pack.id,
      components: { create: [{ productId: gallon.id, quantity: 4, position: 0 }] },
    },
  });
  packWooId = wooPack.id;
});

async function poll() {
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  expect(result).toMatchObject({ status: "SUCCEEDED", failed: 0 });
}

const packLine = (quantity: number) => ({ id: 1, product: packWooId, quantity, price: "219.96" });
const plainLine = { id: 2, name: "Product 2" };

/** The pack line, its gallon line and the plain line of an imported order. */
async function lines(orderId: string) {
  const items = await db.orderItem.findMany({
    where: { orderId },
    orderBy: { createdAt: "asc" },
    include: { components: true },
  });
  return {
    pack: items.find((i) => i.wooLineItemId === 1),
    gallons: items.filter((i) => i.soldAsId !== null),
    plain: items.find((i) => i.wooLineItemId === 2),
  };
}

/** Imports 2 × the pack and the plain line, sets `order` on it and runs `floor` on its lines. */
async function imported(
  order: Prisma.OrderUncheckedUpdateInput = {},
  floor: (
    l: Awaited<ReturnType<typeof lines>>,
    orderId: string,
  ) => Promise<unknown> = async () => {},
) {
  const woo = store.addOrder({ lines: [packLine(2), plainLine] });
  await poll();
  const { id } = await db.order.update({ where: { wooOrderId: woo.id }, data: order });
  await floor(await lines(id), id);
  return { woo, orderId: id };
}

const reload = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const summaryOf = async (id: string) =>
  (await reload(id)).externalChangeSummary as ExternalChangeSummary | null;

const pick = (itemId: string | undefined, pickedQuantity: number) =>
  db.orderItem.update({
    where: { id: itemId ?? "" },
    data: { pickStatus: "PICKED", pickedQuantity },
  });
const pack = (orderId: string, itemId: string | undefined, quantity: number) =>
  db.package.create({
    data: { orderId, number: 1, items: { create: [{ orderItemId: itemId ?? "", quantity }] } },
  });
const note = (orderId: string, orderItemId: string | undefined) =>
  db.note.create({ data: { orderId, orderItemId: orderItemId ?? null, content: "Dented" } });

describe("change detection (SC 9)", () => {
  it("diffs store lines only: component lines are never removed in the store", async () => {
    const { woo, orderId } = await imported({ status: "PICKING" });

    store.editOrder(woo.id, { lines: [packLine(3), plainLine] });
    await poll();

    const summary = await summaryOf(orderId);
    expect(summary?.diff.lines).toEqual({
      added: [],
      removed: [],
      quantity: [{ wooLineItemId: 1, name: "4 Pack 8lb Gallons", from: 2, to: 3 }],
    });
  });
});

describe("untouched order (SC 8)", () => {
  it("raising the pack from 2 to 3 makes 12 gallons", async () => {
    const { woo, orderId } = await imported();

    store.editOrder(woo.id, { lines: [packLine(3), plainLine] });
    await poll();

    expect((await reload(orderId)).externalChangeDetectedAt).toBeNull();
    const { pack: soldAs, gallons } = await lines(orderId);
    expect(soldAs).toMatchObject({ quantity: 3, kitResolution: "AUTO" });
    expect(gallons).toEqual([expect.objectContaining({ quantity: 12, soldAsId: soldAs?.id })]);
  });

  it("removing the pack removes its gallons", async () => {
    const { woo, orderId } = await imported();

    store.editOrder(woo.id, { lines: [plainLine] });
    await poll();

    const after = await lines(orderId);
    expect(after.pack).toBeUndefined();
    expect(after.gallons).toEqual([]);
    expect(after.plain).toBeDefined();
  });

  it("adding a pack line resolves it", async () => {
    const woo = store.addOrder({ lines: [plainLine] });
    await poll();
    const { id } = await db.order.findUniqueOrThrow({ where: { wooOrderId: woo.id } });

    store.editOrder(woo.id, { lines: [plainLine, packLine(1)] });
    await poll();

    const { pack: soldAs, gallons } = await lines(id);
    expect(soldAs).toMatchObject({ quantity: 1, kitResolution: "AUTO" });
    expect(gallons).toEqual([expect.objectContaining({ quantity: 4, soldAsId: soldAs?.id })]);
  });
});

describe("worked order: Apply judges a sold-as line by its components (SC 8)", () => {
  async function flaggedAfter(
    edit: Parameters<FakeStoreAdapter["editOrder"]>[1],
    order: Prisma.OrderUncheckedUpdateInput,
    floor?: (l: Awaited<ReturnType<typeof lines>>, orderId: string) => Promise<unknown>,
  ) {
    const { woo, orderId } = await imported(order, floor);
    store.editOrder(woo.id, edit);
    await poll();
    const flagged = await reload(orderId);
    expect(flagged.externalChangeDetectedAt).not.toBeNull();
    return flagged;
  }
  const apply = (o: { id: string; version: number }) =>
    applyExternalChange(db, admin, { orderId: o.id, expectedVersion: o.version });

  const refusals = [
    {
      name: "lowering the pack below the gallons picked",
      edit: { lines: [packLine(1), plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>) => pick(l.gallons[0]?.id, 6),
      unmet: {
        messageKey: "errors.sync.unmet.belowPicked",
        params: { line: "Gallon", to: 4, picked: 6 },
      },
    },
    {
      name: "lowering the pack below the gallons packed",
      edit: { lines: [packLine(1), plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>, id: string) => pack(id, l.gallons[0]?.id, 5),
      unmet: {
        messageKey: "errors.sync.unmet.belowPacked",
        params: { line: "Gallon", to: 4, packed: 5 },
      },
    },
    {
      name: "lowering the pack when a gallon has a void",
      edit: { lines: [packLine(1), plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>, id: string) =>
        db.itemVoid.create({
          data: {
            orderId: id,
            orderItemId: l.gallons[0]?.id ?? "",
            quantity: 1,
            reason: "Damaged",
            stage: "PICKING",
          },
        }),
      unmet: { messageKey: "errors.sync.unmet.lineVoided", params: { line: "Gallon" } },
    },
    {
      name: "lowering the pack when a gallon has a note",
      edit: { lines: [packLine(1), plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>, id: string) => note(id, l.gallons[0]?.id),
      unmet: {
        messageKey: "errors.sync.unmet.componentHasRecords",
        params: { line: "Gallon", pack: "4 Pack 8lb Gallons" },
      },
    },
    {
      name: "removing the pack when a gallon is picked",
      edit: { lines: [plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>) => pick(l.gallons[0]?.id, 1),
      unmet: {
        messageKey: "errors.sync.unmet.removedStarted",
        params: { line: "4 Pack 8lb Gallons" },
      },
    },
    {
      name: "removing the pack when a gallon has a note",
      edit: { lines: [plainLine] },
      floor: (l: Awaited<ReturnType<typeof lines>>, id: string) => note(id, l.gallons[0]?.id),
      unmet: {
        messageKey: "errors.sync.unmet.componentHasRecords",
        params: { line: "Gallon", pack: "4 Pack 8lb Gallons" },
      },
    },
  ];

  it.each(refusals)("refuses $name and changes nothing", async ({ edit, floor, unmet }) => {
    const order = await flaggedAfter(edit, { status: "PICKING" }, floor);
    const before = await lines(order.id);

    await expect(apply(order)).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.sync.cannotApply",
      unmet: [unmet],
    });
    expect(await lines(order.id)).toEqual(before);
  });

  it("refuses a raised pack quantity past Packing", async () => {
    const order = await flaggedAfter({ lines: [packLine(3), plainLine] }, { status: "QA" });

    await expect(apply(order)).rejects.toMatchObject({
      unmet: [
        {
          messageKey: "errors.sync.unmet.pastPacking",
          params: { line: "4 Pack 8lb Gallons" },
        },
      ],
    });
  });

  it("lowering an allowed pack lowers each component by the same ratio, keeping its picks", async () => {
    const order = await flaggedAfter(
      { lines: [packLine(1), plainLine] },
      { status: "PICKING" },
      (l) => pick(l.gallons[0]?.id, 3),
    );
    const [gallon] = (await lines(order.id)).gallons;

    await apply(order);

    const after = await lines(order.id);
    expect(after.pack).toMatchObject({ quantity: 1 });
    expect(after.gallons).toEqual([
      expect.objectContaining({ id: gallon?.id, quantity: 4, pickedQuantity: 3 }),
    ]);
  });

  it("raising a pack still in Picking raises each component by the same ratio", async () => {
    const order = await flaggedAfter(
      { lines: [packLine(3), plainLine] },
      { status: "PICKING" },
      (l) => pick(l.gallons[0]?.id, 2),
    );
    const [gallon] = (await lines(order.id)).gallons;

    await apply(order);

    expect((await lines(order.id)).gallons).toEqual([
      expect.objectContaining({ id: gallon?.id, quantity: 12, pickedQuantity: 2 }),
    ]);
  });

  it("removes an untouched pack and its gallons on a worked order", async () => {
    const order = await flaggedAfter({ lines: [plainLine] }, { status: "PICKING" }, (l) =>
      pick(l.plain?.id, 1),
    );

    await apply(order);

    const after = await lines(order.id);
    expect(after.pack).toBeUndefined();
    expect(after.gallons).toEqual([]);
  });

  it("re-resolves a resolvable pack: a note elsewhere on a pending order doesn't block it", async () => {
    const order = await flaggedAfter({ lines: [packLine(3), plainLine] }, {}, (l, id) =>
      note(id, l.plain?.id),
    );

    await apply(order);

    const { pack: soldAs, gallons } = await lines(order.id);
    expect(gallons).toEqual([expect.objectContaining({ quantity: 12, soldAsId: soldAs?.id })]);
  });
});

describe("resolvableLineIds", () => {
  it("includes every sold-as line of an untouched pending order", async () => {
    const { orderId } = await imported();
    const { pack: soldAs } = await lines(orderId);

    expect((await resolvableLineIds(db, orderId, new Date())).has(soldAs?.id ?? "")).toBe(true);
  });

  it.each([
    ["a picked component", (l: Awaited<ReturnType<typeof lines>>) => pick(l.gallons[0]?.id, 1)],
    [
      "a QA-verified component",
      (l: Awaited<ReturnType<typeof lines>>) =>
        db.orderItem.update({
          where: { id: l.gallons[0]?.id ?? "" },
          data: { pickedQuantity: 1, qaVerifiedQuantity: 1 },
        }),
    ],
    [
      "a component with a note",
      (l: Awaited<ReturnType<typeof lines>>, id: string) => note(id, l.gallons[0]?.id),
    ],
  ] as const)("leaves out a line with %s", async (_name, floor) => {
    const { orderId } = await imported({}, floor);
    const { pack: soldAs } = await lines(orderId);

    expect((await resolvableLineIds(db, orderId, new Date())).has(soldAs?.id ?? "")).toBe(false);
  });

  it.each([
    ["the order left Pending", () => ({ status: "PICKING" as const })],
    ["the order has a live claim", () => ({ claimedById: admin.userId, claimedAt: new Date() })],
  ])("is empty once %s", async (_name, order) => {
    const { orderId } = await imported(order());

    expect(await resolvableLineIds(db, orderId, new Date())).toEqual(new Set());
  });

  // SPEC-inserts "Changing or removing an inserted line": the same rule covers inserted lines.
  async function insertedLines(orderId: string) {
    const flyer = await db.orderItem.create({
      data: { orderId, insertedById: admin.userId, name: "Flyer", quantity: 1, unitPriceCents: 0 },
    });
    const kit = await db.kit.findFirstOrThrow();
    const samples = await db.orderItem.create({
      data: {
        orderId,
        insertedById: admin.userId,
        name: kit.name,
        kitId: kit.id,
        kitVersion: kit.version,
        quantity: 1,
        unitPriceCents: 0,
      },
    });
    const sample = await db.orderItem.create({
      data: { orderId, soldAsId: samples.id, name: "Gallon", quantity: 4, unitPriceCents: 0 },
    });
    return { flyer, samples, sample };
  }

  it("includes untouched inserted lines, and still the store lines, never a component", async () => {
    const { orderId } = await imported();
    const { pack: soldAs, plain, gallons } = await lines(orderId);
    const { flyer, samples, sample } = await insertedLines(orderId);

    const ids = await resolvableLineIds(db, orderId, new Date());

    expect(ids).toEqual(new Set([soldAs?.id, plain?.id, flyer.id, samples.id]));
    expect(ids.has(sample.id) || ids.has(gallons[0]?.id ?? "")).toBe(false);
  });

  it("leaves out an inserted line whose component was picked", async () => {
    const { orderId } = await imported();
    const { flyer, samples, sample } = await insertedLines(orderId);
    await pick(sample.id, 1);

    const ids = await resolvableLineIds(db, orderId, new Date());

    expect(ids.has(samples.id)).toBe(false);
    expect(ids.has(flyer.id)).toBe(true);
  });

  it("isn't blocked by a note on another line", async () => {
    const { orderId } = await imported({}, (l, id) => note(id, l.plain?.id));
    const { pack: soldAs } = await lines(orderId);

    expect((await resolvableLineIds(db, orderId, new Date())).has(soldAs?.id ?? "")).toBe(true);
  });
});
