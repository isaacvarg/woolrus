import type { PickGroupFilter, PickGroupMatch } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { type Actor, systemActor } from "../permissions";
import { updateSettings } from "../settings/service";
import { createBatch, getBatch } from "./batches";
import { createPickGroup } from "./groups";
import { getBatchSuggestions, getPickGroups, SUGGESTION_CANDIDATES } from "./queries";

// SPEC-picking A1, success criteria 19 and 20: the suggestions read over real Pending orders.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
let age = 1000;
/** Each order is a minute newer than the last, so queue order is creation order. */
function pendingOrder(spec: Parameters<typeof createOrder>[1] = {}) {
  age -= 1;
  return createOrder(db, { orderedAt: minutesAgo(age), ...spec });
}

/** A product line to share: the first order's line, which later orders copy with `sameAs`. */
async function sharingOrders(count: number) {
  const first = await pendingOrder({ lines: [{ name: "Gallon X", quantity: 2 }] });
  const item = first.items[0] as NonNullable<(typeof first.items)[0]>;
  const rest = [];
  for (let i = 1; i < count; i++) {
    rest.push(await pendingOrder({ lines: [{ sameAs: item, quantity: 1 }, { name: `Own ${i}` }] }));
  }
  return [first, ...rest].map((b) => b.order);
}

describe("getBatchSuggestions", () => {
  it("groups Pending orders by the products they share", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const [a, b, c] = await sharingOrders(3);
    await pendingOrder({ lines: [{ name: "Candle" }] });

    const result = await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) });

    expect(result.openBatch).toBeNull();
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]).toMatchObject({
      orders: [a, b, c].map((o) => ({ id: o?.id, number: o?.number, version: o?.version })),
      units: 2 + 2 + 2,
      stops: 3,
      oldest: { number: a?.number },
      shared: [{ name: "Gallon X", units: 4, orders: 3 }],
    });
  });

  it("starts from the most urgent order, ahead of an older one (A1 criterion 17)", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const [older] = await sharingOrders(1);
    const item = (await db.orderItem.findFirstOrThrow({ where: { orderId: older?.id } })) as never;
    const urgent = await pendingOrder({ priority: 2, lines: [{ sameAs: item }] });

    const [suggestion] = (
      await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) })
    ).suggestions;

    expect(suggestion?.orders.map((o) => o.id)).toEqual([urgent.order.id, older?.id]);
    expect(suggestion?.oldest.number).toBe(older?.number);
  });

  it("counts stops as the batch screen groups them", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const first = await pendingOrder({ lines: [{ variation: {} }, { sku: "loose-1" }, {}] });
    const [v, loose] = first.items;
    await pendingOrder({ lines: [{ sameAs: v as never }, { sameAs: loose as never }, {}] });
    await pendingOrder({ lines: [{ sameAs: v as never }, { noProduct: true, sku: "nope" }] });

    const [suggestion] = (
      await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) })
    ).suggestions;
    const batch = await createBatch(db, picker, {
      idempotencyKey: "stops",
      orders: (suggestion?.orders ?? []).map((o) => ({ id: o.id, expectedVersion: o.version })),
    });

    expect(suggestion?.orders).toHaveLength(3);
    expect(suggestion?.stops).toBe((await getBatch(db, picker, { id: batch.id })).groups.length);
  });

  it("leaves out orders that aren't Pending, others' live claims and nothing to pick", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const other = await createActor(db, ["PICKER"]);
    const [start] = await sharingOrders(1);
    const item = (await db.orderItem.findFirstOrThrow({ where: { orderId: start?.id } })) as never;
    const shared = { lines: [{ sameAs: item }] };

    const mine = await pendingOrder({
      ...shared,
      claimedById: picker.userId,
      claimedAt: minutesAgo(1),
    });
    const lapsed = await pendingOrder({
      ...shared,
      claimedById: other.userId,
      claimedAt: minutesAgo(90),
    });
    await pendingOrder({ ...shared, claimedById: other.userId, claimedAt: minutesAgo(1) });
    await pendingOrder({ ...shared, status: "PICKING" });
    await pendingOrder({ ...shared, status: "ON_HOLD" });
    await pendingOrder({ lines: [{ sameAs: item, voids: [{ quantity: 1 }] }] });
    await pendingOrder({ lines: [{ physical: false, name: "Rush Order" }] });

    const [suggestion] = (
      await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) })
    ).suggestions;

    expect(suggestion?.orders.map((o) => o.id)).toEqual([
      start?.id,
      mine.order.id,
      lapsed.order.id,
    ]);
  });

  it("uses the batch size and suggestion count settings", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    await updateSettings(db, admin, { pickBatchMaxOrders: 2, pickBatchSuggestionCount: 2 });
    await sharingOrders(7);

    const { suggestions } = await getBatchSuggestions(db, picker, {
      zoneId: await standardZoneId(db),
    });

    expect(suggestions.map((s) => s.orders.length)).toEqual([2, 2]);
  });

  it("weighs lines from the variation, else the product, and applies the cart limit (A1 criterion 18)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    // 50 lb. The top order (20 lb, from its variation) can take the 20 lb match but not the 60 lb
    // order ahead of it, which is over the limit by itself.
    await updateSettings(db, admin, { pickBatchMaxWeightOz: 800 });
    const top = await pendingOrder({
      lines: [{ name: "Gallon X", size: { weightOz: 80 }, variation: { weightOz: 320 } }],
    });
    const gallon = top.items[0] as never;
    const heavy = await pendingOrder({ lines: [{ sameAs: gallon, quantity: 3 }] });
    const light = await pendingOrder({ lines: [{ sameAs: gallon }, { name: "Bare", size: {} }] });

    const [first, second] = (
      await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) })
    ).suggestions;

    expect(first).toMatchObject({
      orders: [{ id: top.order.id }, { id: light.order.id }],
      weightOz: 640,
      missingWeightCount: 1,
      overWeight: false,
    });
    expect(second).toMatchObject({
      orders: [{ id: heavy.order.id }],
      weightOz: 960,
      overWeight: true,
    });
  });

  it("reports the picker's open batch", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const [a, b, c, d] = await sharingOrders(4);
    const batch = await createBatch(db, picker, {
      idempotencyKey: "open",
      orders: [a, b].map((o) => ({ id: o?.id as string, expectedVersion: o?.version as number })),
    });

    const result = await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) });

    expect(result.openBatch).toEqual({ id: batch.id, number: batch.number });
    // The batch's orders are Picking now: only the rest are suggested.
    expect(result.suggestions[0]?.orders.map((o) => o.id)).toEqual([c?.id, d?.id]);
  });

  it("doesn't report a batch with nothing live left in it", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const [a, b] = await sharingOrders(2);
    await createBatch(db, picker, {
      idempotencyKey: "spent",
      orders: [a, b].map((o) => ({ id: o?.id as string, expectedVersion: o?.version as number })),
    });
    await db.order.updateMany({ data: { status: "PACKING" } });

    expect(
      (await getBatchSuggestions(db, picker, { zoneId: await standardZoneId(db) })).openBatch,
    ).toBeNull();
  });

  it("forbids anyone who can't pick", async () => {
    const packer = await createActor(db, ["PACKER"]);
    await expect(
      getBatchSuggestions(db, packer, { zoneId: await standardZoneId(db) }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      getBatchSuggestions(db, systemActor, { zoneId: await standardZoneId(db) }),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });
});

describe("getPickGroups", () => {
  let keys = 0;
  const addGroup = async (
    name: string,
    filters: PickGroupFilter[],
    match: PickGroupMatch = "any",
  ) => {
    const admin = await createActor(db, ["ADMIN"]);
    keys += 1;
    return createPickGroup(db, admin, {
      idempotencyKey: `group-read-${String(keys).padStart(4, "0")}`,
      name,
      filters,
      match,
    });
  };
  const read = async (actor: Actor) =>
    getPickGroups(db, actor, { zoneId: await standardZoneId(db) });
  const ids = (card?: { orders: { id: string }[] }) => card?.orders.map((o) => o.id);

  it("sorts the Pending orders into groups by name, SKU and item type, then the catch-all", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const fragrance = "0f4c1a52-6c1e-4b2f-9a59-3b0e5a2f7c11";
    const samples = await addGroup("Samples", [{ type: "nameContains", value: "sample" }]);
    const smp = await addGroup("SMP", [{ type: "skuContains", value: "-smp" }]);
    const oils = await addGroup("Oils", [{ type: "itemType", lumexiaItemTypeId: fragrance }]);

    const sample = await pendingOrder({ lines: [{ name: "Yarn Sample card" }] });
    // The variation's SKU is read before the product's.
    const bySku = await pendingOrder({
      lines: [{ sku: "WOOL-1", variation: { sku: "WOOL-SMP" } }],
    });
    const oil = await pendingOrder({ lines: [{ name: "Lavender oil" }] });
    await db.product.update({
      where: { id: oil.items[0]?.productId as string },
      data: { lumexiaItemTypeId: fragrance },
    });
    const plain = await pendingOrder({ lines: [{ name: "Candle" }] });

    const result = await read(picker);

    expect(result.groups.map((c) => c.group?.name ?? null)).toEqual([
      samples.name,
      smp.name,
      oils.name,
      null,
    ]);
    expect(result.groups.map(ids)).toEqual([
      [sample.order.id],
      [bySku.order.id],
      [oil.order.id],
      [plain.order.id],
    ]);
    expect(result).toMatchObject({ openBatch: null, truncated: false, catchAllName: null });
  });

  it("uses the same candidates as suggestions, and lines a batch walks for", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const other = await createActor(db, ["PICKER"]);
    await addGroup("Samples", [{ type: "nameContains", value: "sample" }]);
    const shared = await pendingOrder({ lines: [{ name: "Sample" }] });
    const item = shared.items[0] as never;
    await pendingOrder({ lines: [{ sameAs: item }], status: "PICKING" });
    await pendingOrder({
      lines: [{ sameAs: item }],
      claimedById: other.userId,
      claimedAt: minutesAgo(1),
    });
    // A Rush Order line or a fully voided line never makes an order match.
    const rush = await pendingOrder({
      lines: [{ physical: false, name: "Sample rush" }, { name: "Candle" }],
    });
    const voided = await pendingOrder({
      lines: [{ sameAs: item, voids: [{ quantity: 1 }] }, { name: "Candle" }],
    });

    const [samples, rest] = (await read(picker)).groups;

    expect(ids(samples)).toEqual([shared.order.id]);
    expect(ids(rest)).toEqual([rush.order.id, voided.order.id]);
  });

  // SPEC-picking A3, criterion 29: only lines a batch walks for count against "Only these items".
  it("lets a Rush Order or fully voided line ride along in an all group", async () => {
    const picker = await createActor(db, ["PICKER"]);
    await addGroup("Pails", [{ type: "nameContains", value: "pail" }], "all");
    const pail = await pendingOrder({ lines: [{ name: "Wax pail" }] });
    const candle = await pendingOrder({ lines: [{ name: "Candle" }] });
    const rush = await pendingOrder({
      lines: [{ physical: false, name: "Rush Order" }, { sameAs: pail.items[0] as never }],
    });
    const voided = await pendingOrder({
      lines: [{ sameAs: candle.items[0] as never, voids: [{ quantity: 1 }] }, { name: "Dye pail" }],
    });
    const mixed = await pendingOrder({ lines: [{ name: "Wax pail 2" }, { name: "Oil" }] });
    // Partly voided: one candle is still to pick, so it still turns the order away.
    const partlyVoided = await pendingOrder({
      lines: [
        { sameAs: candle.items[0] as never, quantity: 2, voids: [{ quantity: 1 }] },
        { name: "Wax pail 3" },
      ],
    });

    const [pails, rest] = (await read(picker)).groups;

    expect(ids(pails)).toEqual([pail.order.id, rush.order.id, voided.order.id]);
    expect(ids(rest)).toEqual([candle.order.id, mixed.order.id, partlyVoided.order.id]);
  });

  it("puts an order in every matching group with several groups on, and names the catch-all", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    await addGroup("Samples", [{ type: "nameContains", value: "sample" }]);
    await addGroup("Pails", [{ type: "nameContains", value: "pail" }]);
    const both = await pendingOrder({ lines: [{ name: "Sample" }, { name: "Pail" }] });

    expect((await read(picker)).groups.map(ids)).toEqual([[both.order.id], [], []]);

    await updateSettings(db, admin, {
      pickGroupsAllowMultiple: true,
      pickGroupCatchAllName: "Bases",
    });
    const result = await read(picker);
    expect(result.groups.map(ids)).toEqual([[both.order.id], [both.order.id], []]);
    expect(result.catchAllName).toBe("Bases");
  });

  it("gives each group a batch of one cart", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    await updateSettings(db, admin, { pickBatchMaxOrders: 2 });
    const [a, b] = await sharingOrders(3);

    const [rest] = (await read(picker)).groups;

    expect(rest?.batch.orders.map((o) => o.id)).toEqual([a?.id, b?.id]);
    expect(rest?.orders).toHaveLength(3);
  });

  it("reports the open batch and a truncated read", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const [a, b] = await sharingOrders(2);
    const batch = await createBatch(db, picker, {
      idempotencyKey: "groups-open",
      orders: [a, b].map((o) => ({ id: o?.id as string, expectedVersion: o?.version as number })),
    });
    expect((await read(picker)).openBatch).toEqual({ id: batch.id, number: batch.number });

    // Copies of a bare Pending order, newer than the rest: they fill the cap with nothing to pick.
    const { order: bare } = await pendingOrder({ lines: [] });
    await db.$executeRaw`
      INSERT INTO orders
      SELECT (jsonb_populate_record(NULL::orders, to_jsonb(o) || jsonb_build_object(
        'id', gen_random_uuid(),
        'woo_order_id', 900000 + n,
        'number', 'T' || n,
        'ordered_at', o.ordered_at + n * interval '1 second'))).*
      FROM orders o, generate_series(1, ${SUGGESTION_CANDIDATES}::int) AS n
      WHERE o.id = ${bare.id}::uuid`;
    expect((await read(picker)).truncated).toBe(true);
  });

  it("forbids a Packer and a picker without the zone", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const elsewhere = await createActor(db, ["PICKER"], { zoneIds: [] });
    await expect(read(packer)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(read(elsewhere)).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});
