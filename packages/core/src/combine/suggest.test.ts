import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import { refreshAddressKey } from "./address-key";
import { combineOrders } from "./combine";
import { dismissCombine, suggestCombines } from "./suggest";

// SPEC-combined-orders "Address key and suggestions", success criteria 1–4 (#263).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const admin = () => createActor(db, ["ADMIN"]);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const address = {
  name: "Ana Pérez",
  address1: "123 Main St",
  address2: "Apt 4",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const elsewhere = { ...address, address1: "9 Elm St" };

let minute = 600;
/** An order at `address`, each one a minute later than the last. */
const order = (spec: OrderSpec = {}) => {
  minute -= 1;
  return createOrder(db, {
    status: "PENDING",
    shippingAddress: address,
    orderedAt: minutesAgo(minute),
    ...spec,
  }).then((b) => b.order);
};

const numbersOf = async () =>
  (await suggestCombines(db, await admin())).map((s) => s.orders.map((o) => o.number));

describe("suggestCombines", () => {
  it("suggests Pending orders whose addresses differ only in how they're written", async () => {
    await order({ number: "1234" });
    await order({
      number: "1240",
      shippingAddress: { ...address, name: "ANA PEREZ", address2: "#4", postalCode: "78701-1234" },
    });
    await order({ number: "1300", shippingAddress: elsewhere });

    const [suggestion, ...rest] = await suggestCombines(db, await admin());

    expect(rest).toEqual([]);
    expect(suggestion).toMatchObject({ group: null, warnings: [] });
    expect(suggestion?.orders.map((o) => o.number)).toEqual(["1234", "1240"]);
    expect(suggestion?.orders[0]).toMatchObject({
      status: "PENDING",
      itemCount: 1,
      inGroup: false,
      customerName: "Test Customer",
    });
  });

  it("needs a Pending order: two orders past Pending aren't suggested", async () => {
    await order({ status: "PICKING" });
    await order({ status: "PACKING" });
    expect(await numbersOf()).toEqual([]);
  });

  it("never suggests across zones, in a freight zone, on hold, labelled or closed", async () => {
    const cold = await db.zone.create({
      data: {
        name: "Cold",
        position: 1,
        stageOrder: "PICK_PACK_QA",
        shippingMode: "CARRIER_LABELS",
      },
    });
    const freight = await db.zone.create({
      data: { name: "Freight", position: 2, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
    });
    await order({ number: "1" });
    await order({ number: "2", zoneId: cold.id });
    await order({ number: "3", zoneId: freight.id });
    await order({ number: "4", zoneId: freight.id });
    await order({ number: "5", status: "ON_HOLD", heldFromStatus: "PENDING", holdReason: "x" });
    await order({ number: "6", status: "COMPLETED" });
    await order({ number: "7", status: "CANCELLED" });
    await createOrder(db, {
      number: "8",
      status: "QA",
      shippingAddress: address,
      lines: [{ quantity: 1, pickStatus: "PICKED" }],
      packages: [{ items: [{ line: 0, quantity: 1 }], label: "ACTIVE" }],
    });
    expect(await numbersOf()).toEqual([]);
  });

  it("leaves out an order a live multi-box label covers through its link rows", async () => {
    await order({ number: "1" });
    const { order: labelled, packages } = await createOrder(db, {
      number: "2",
      status: "PENDING",
      shippingAddress: address,
      orderedAt: minutesAgo(0),
      packages: [{}, {}],
    });
    const label = await createLinkedLabel(db, {
      orderId: labelled.id,
      packageIds: packages.map((p) => p.id),
    });
    expect(await numbersOf()).toEqual([]);

    await db.shippingLabel.update({ where: { id: label.id }, data: { status: "VOIDED" } });
    expect(await numbersOf()).toEqual([["1", "2"]]);
  });

  it("suggests adding a Pending order to a live combined order at the same address", async () => {
    const actor = await admin();
    const lead = await order({ number: "1234" });
    const other = await order({ number: "1240" });
    const group = await combineOrders(db, actor, {
      orders: [lead, other].map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    await order({ number: "1251" });

    const [suggestion, ...rest] = await suggestCombines(db, actor);

    expect(rest).toEqual([]);
    expect(suggestion?.group).toEqual({ id: group.id, version: group.version, leadNumber: "1234" });
    expect(suggestion?.orders.map((o) => [o.number, o.inGroup])).toEqual([
      ["1234", true],
      ["1240", true],
      ["1251", false],
    ]);
  });

  it("still matches a lead whose ship-to the carrier corrected", async () => {
    const actor = await admin();
    const lead = await order({ number: "1234" });
    const other = await order({ number: "1240" });
    const group = await combineOrders(db, actor, {
      orders: [lead, other].map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    // The rate fetch stores the checked address, corrected, next to the one it resolved.
    await db.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: lead.id },
        data: {
          shipTo: { ...address, city: "AUSTIN CITY", postalCode: "78701-0042" },
          shipToOriginal: address,
          shipToStatus: "CORRECTED",
        },
      });
      await refreshAddressKey(tx, lead.id);
    });
    const late = await order({ number: "1251" });

    const [suggestion] = await suggestCombines(db, actor);
    expect(suggestion?.group?.id).toBe(group.id);
    expect(suggestion?.orders.map((o) => o.number)).toEqual(["1234", "1240", "1251"]);
    await expect(
      combineOrders(db, actor, {
        orders: [{ id: late.id, expectedVersion: late.version }],
        group: { id: group.id, expectedVersion: group.version },
        reason: "Same address",
      }),
    ).resolves.toMatchObject({ members: expect.any(Array) });
  });

  it("offers the oldest orders up to the 10-order maximum, keeping a Pending one", async () => {
    // Ten past Pending, then two Pending: the set keeps the oldest nine and the oldest Pending.
    for (let i = 0; i < 10; i++) await order({ number: `P${i}`, status: "PICKING" });
    await order({ number: "N1" });
    await order({ number: "N2" });

    const suggestions = await suggestCombines(db, await admin());

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.orders.map((o) => o.number)).toEqual([
      ...Array.from({ length: 9 }, (_, i) => `P${i}`),
      "N1",
    ]);
    // And it can be combined as suggested.
    const combined = await combineOrders(db, await admin(), {
      orders: (suggestions[0]?.orders ?? []).map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    expect(combined.members).toHaveLength(10);
  });

  it("adds only as many orders as a combined order has room for, and none to a full one", async () => {
    const actor = await admin();
    const members = [];
    for (let i = 0; i < 9; i++) members.push(await order({ number: `M${i}` }));
    const group = await combineOrders(db, actor, {
      orders: members.map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    const first = await order({ number: "N1" });
    await order({ number: "N2" });

    const [add, ...rest] = await suggestCombines(db, actor);
    expect(rest).toEqual([]);
    expect(add?.orders).toHaveLength(10);
    expect(add?.orders.filter((o) => !o.inGroup).map((o) => o.number)).toEqual(["N1"]);

    await combineOrders(db, actor, {
      orders: [{ id: first.id, expectedVersion: first.version }],
      group: { id: group.id, expectedVersion: group.version },
      reason: "Same address",
    });
    // Full: N2 is left alone rather than offered a guaranteed failure.
    expect(await numbersOf()).toEqual([]);
  });

  it("warns about different shipping methods, customer emails and orders past Pending", async () => {
    const a = await order({ shippingMethod: "Ground" });
    const b = await order({ shippingMethod: "Express", status: "PICKING" });
    await db.order.update({ where: { id: a.id }, data: { customerEmail: "ana@example.com" } });
    await db.order.update({ where: { id: b.id }, data: { customerEmail: "ANA@work.example" } });

    const [suggestion] = await suggestCombines(db, await admin());

    expect(suggestion?.warnings).toEqual(["shippingMethod", "customerEmail", "pastPending"]);
  });

  it("gives no warning when methods and emails match but for case", async () => {
    const a = await order({ shippingMethod: "Ground" });
    const b = await order({ shippingMethod: "ground" });
    await db.order.update({ where: { id: a.id }, data: { customerEmail: "ana@example.com" } });
    await db.order.update({ where: { id: b.id }, data: { customerEmail: "Ana@Example.com" } });
    const [suggestion] = await suggestCombines(db, await admin());
    expect(suggestion?.warnings).toEqual([]);
  });

  it("is forbidden for every role but Admin", async () => {
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "SCHEDULER", "REPORTS"] as const) {
      const actor = await createActor(db, [role]);
      await expect(suggestCombines(db, actor)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
  });
});

describe("dismissCombine", () => {
  it("hides the set until a new matching order joins it", async () => {
    const actor = await admin();
    const a = await order({ number: "1" });
    const b = await order({ number: "2" });
    const c = await order({ number: "3" });

    await dismissCombine(db, actor, { orderIds: [c.id, a.id, b.id] });
    expect(await numbersOf()).toEqual([]);
    // Each pair once, lower id first; dismissing again changes nothing.
    await dismissCombine(db, actor, { orderIds: [a.id, b.id] });
    const pairs = await db.combineDismissal.findMany();
    expect(pairs).toHaveLength(3);
    for (const pair of pairs) {
      expect(pair.orderAId < pair.orderBId).toBe(true);
      expect(pair.dismissedById).toBe(actor.userId);
    }

    await order({ number: "4" });
    expect(await numbersOf()).toEqual([["1", "2", "3", "4"]]);
  });

  it("hides an Add suggestion until another order matches the group", async () => {
    const actor = await admin();
    const lead = await order({ number: "1" });
    const other = await order({ number: "2" });
    await combineOrders(db, actor, {
      orders: [lead, other].map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    const joining = await order({ number: "3" });

    await dismissCombine(db, actor, { orderIds: [lead.id, other.id, joining.id] });

    expect(await numbersOf()).toEqual([]);
    // The members' own pair isn't stored: they are combined already.
    expect(await db.combineDismissal.count()).toBe(2);
    await order({ number: "4" });
    expect(await numbersOf()).toEqual([["1", "2", "3", "4"]]);
  });

  it("refuses an order that doesn't exist", async () => {
    const a = await order();
    await expect(
      dismissCombine(db, await admin(), { orderIds: [a.id, crypto.randomUUID()] }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST", messageKey: "errors.validation" });
  });

  it("is forbidden for every role but Admin", async () => {
    const a = await order();
    const b = await order();
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "SCHEDULER", "REPORTS"] as const) {
      const actor = await createActor(db, [role]);
      await expect(dismissCombine(db, actor, { orderIds: [a.id, b.id] })).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
    }
    expect(await db.combineDismissal.count()).toBe(0);
  });
});
