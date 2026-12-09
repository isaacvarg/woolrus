import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import type { Actor } from "../permissions";
import { combineOrders } from "./combine";

// SPEC-combined-orders "Combining" (#262): an Admin combines 2…10 Pending orders to the same
// address. The earliest is the lead. Every refusal has its own error key.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const reason = "Same address";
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
/** The same place, written differently: matches `address` on the key. */
const sameAddress = { ...address, name: "ANA PEREZ", address2: "#4", postalCode: "78701-1234" };

const pending = (spec: OrderSpec = {}) =>
  createOrder(db, { status: "PENDING", shippingAddress: address, ...spec }).then((b) => b.order);

const combine = (
  actor: Actor,
  orders: { id: string; version: number }[],
  extra: { reason?: string; group?: { id: string; version: number } } = {},
) =>
  combineOrders(db, actor, {
    orders: orders.map((o) => ({ id: o.id, expectedVersion: o.version })),
    reason: extra.reason ?? reason,
    ...(extra.group ? { group: { id: extra.group.id, expectedVersion: extra.group.version } } : {}),
  });

const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

describe("combineOrders", () => {
  it("combines two Pending orders to the same address, with the earliest as lead", async () => {
    const actor = await admin();
    const later = await pending({ number: "1240", orderedAt: minutesAgo(10) });
    const earlier = await pending({
      number: "1234",
      orderedAt: minutesAgo(60),
      shippingAddress: sameAddress,
    });

    const view = await combine(actor, [later, earlier]);

    const group = await db.orderGroup.findUniqueOrThrow({ where: { id: view.id } });
    expect(group).toMatchObject({
      leadOrderId: earlier.id,
      createdById: actor.userId,
      dissolvedAt: null,
      version: 1,
    });
    for (const order of [earlier, later]) {
      expect(await row(order.id)).toMatchObject({
        groupId: group.id,
        status: "PENDING",
        version: order.version + 1,
      });
    }
    expect(view).toMatchObject({ id: group.id, leadOrderId: earlier.id, dissolvedAt: null });
    expect(view.members.map((m) => m.number)).toEqual(["1234", "1240"]);
    // Nothing moves on the floor: no stage events.
    expect(await db.orderStageEvent.count()).toBe(0);
  });

  it("puts up to 10 orders in one group, lead first, then by order date", async () => {
    const actor = await admin();
    const orders = [];
    for (let i = 0; i < 10; i++) {
      orders.push(await pending({ number: String(2000 + i), orderedAt: minutesAgo(100 - i) }));
    }
    const view = await combine(actor, orders.toReversed());
    expect(view.leadOrderId).toBe(orders[0]?.id);
    expect(view.members.map((m) => m.number)).toEqual(orders.map((o) => o.number));
  });

  it("releases claims on the members", async () => {
    const actor = await admin();
    const picker = await createActor(db, ["PICKER"]);
    const claimed = await pending({ claimedById: picker.userId });
    const other = await pending();

    await combine(actor, [claimed, other]);

    expect(await row(claimed.id)).toMatchObject({ claimedById: null, claimedAt: null });
  });

  it("writes an audit row and an activity entry on each member", async () => {
    const actor = await admin();
    const a = await pending({ number: "1234", orderedAt: minutesAgo(60) });
    const b = await pending({ number: "1240", orderedAt: minutesAgo(30) });
    const c = await pending({ number: "1251", orderedAt: minutesAgo(10) });

    const view = await combine(actor, [a, b, c]);

    for (const [order, others] of [
      [a, ["1240", "1251"]],
      [b, ["1234", "1251"]],
      [c, ["1234", "1240"]],
    ] as const) {
      const audit = await db.auditEvent.findFirstOrThrow({
        where: { orderId: order.id, action: "order.combine" },
      });
      expect(audit).toMatchObject({ actorId: actor.userId, entityType: "Order" });
      expect(audit.before).toMatchObject({ groupId: null, version: order.version });
      expect(audit.after).toMatchObject({
        groupId: view.id,
        leadOrderId: a.id,
        combinedWith: others,
        reason,
        version: order.version + 1,
      });

      const { entries } = await fullActivity(db, actor, { id: order.id });
      const entry = entries.find((e) => e.action === "order.combine");
      expect(entry).toMatchObject({
        category: "status",
        actor: { name: "Test User" },
        params: { numbers: others.map((n) => `#${n}`).join(", "), reason },
      });
    }
  });

  describe("adding to a combined order (#263)", () => {
    const grouped = async () => {
      const actor = await admin();
      const lead = await pending({ number: "1234", orderedAt: minutesAgo(30) });
      const other = await pending({ number: "1240", orderedAt: minutesAgo(20) });
      const view = await combine(actor, [lead, other]);
      return { actor, lead, other, view };
    };

    it("adds a Pending order; the lead stays the lead, even when the new one is earlier", async () => {
      const { actor, lead, other, view } = await grouped();
      const earlier = await pending({ number: "1200", orderedAt: minutesAgo(90) });

      const added = await combine(actor, [earlier], { group: view });

      expect(added.id).toBe(view.id);
      expect(added.leadOrderId).toBe(lead.id);
      expect(added.version).toBe(view.version + 1);
      expect(added.members.map((m) => m.number)).toEqual(["1234", "1200", "1240"]);
      expect(await row(earlier.id)).toMatchObject({
        groupId: view.id,
        version: earlier.version + 1,
      });
      // Each member is written, so its open screens go stale; the members name the new order.
      expect(await row(other.id)).toMatchObject({ version: other.version + 2 });
      const audits = await db.auditEvent.findMany({
        where: { action: "order.combine", orderId: { in: [lead.id, earlier.id] } },
        orderBy: { at: "desc" },
      });
      expect(audits.find((a) => a.orderId === lead.id)?.after).toMatchObject({
        combinedWith: ["1200"],
      });
      expect(audits.find((a) => a.orderId === earlier.id)?.after).toMatchObject({
        combinedWith: ["1234", "1240"],
        leadOrderId: lead.id,
      });
    });

    it("moves the new order's packages to the lead", async () => {
      const { actor, lead, view } = await grouped();
      const { order: boxed, packages } = await createOrder(db, {
        status: "PENDING",
        shippingAddress: address,
        packages: [{}],
      });

      await combine(actor, [boxed], { group: view });

      const moved = await db.package.findUniqueOrThrow({ where: { id: packages[0]?.id } });
      expect(moved).toMatchObject({ orderId: lead.id, number: 1 });
    });

    it("refuses a stale group, another address, a held order and an 11th member", async () => {
      const { actor, view } = await grouped();
      const elsewhere = await pending({ shippingAddress: { ...address, address1: "9 Elm St" } });
      await expect(combine(actor, [elsewhere], { group: view })).rejects.toMatchObject({
        messageKey: "errors.combine.addressMismatch",
      });
      const held = await pending({ status: "ON_HOLD", heldFromStatus: "PENDING", holdReason: "x" });
      await expect(combine(actor, [held], { group: view })).rejects.toMatchObject({
        messageKey: "errors.combine.notCombinable",
      });
      const fresh = await pending();
      await expect(
        combine(actor, [fresh], { group: { ...view, version: view.version + 1 } }),
      ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });
      const more = [];
      for (let i = 0; i < 9; i++) more.push(await pending());
      await expect(combine(actor, more, { group: view })).rejects.toMatchObject({
        messageKey: "errors.combine.tooMany",
      });
      expect(await row(fresh.id)).toMatchObject({ groupId: null });
    });
  });

  describe("past Pending (#269)", () => {
    it("sends every member to the earliest stage, keeping picks and packed units", async () => {
      const actor = await admin();
      const picker = await createActor(db, ["PACKER"]);
      const { order: packing, packages } = await createOrder(db, {
        status: "PACKING",
        number: "1234",
        orderedAt: minutesAgo(60),
        shippingAddress: address,
        claimedById: picker.userId,
        claimedAt: new Date(),
        lines: [{ quantity: 2, pickStatus: "PICKED" }],
        packages: [
          { items: [{ line: 0, quantity: 2, verified: true }], rates: [{ selected: true }] },
        ],
      });
      const box = packages[0];
      if (!box) throw new Error("fixture");
      await db.package.update({
        where: { id: box.id },
        data: { boxConfirmedAt: new Date(), boxConfirmedById: actor.userId, ratesStatus: "READY" },
      });
      const fresh = await pending({ number: "1240", orderedAt: minutesAgo(10) });

      const view = await combine(actor, [packing, fresh]);

      expect(view.leadOrderId).toBe(packing.id);
      for (const id of [packing.id, fresh.id]) {
        expect(await row(id)).toMatchObject({ status: "PENDING", claimedById: null });
      }
      // Picks and packed units stay; the box's QA, confirmation and rates don't.
      expect(await db.orderItem.findFirstOrThrow({ where: { orderId: packing.id } })).toMatchObject(
        {
          pickedQuantity: 2,
        },
      );
      expect(await db.packageItem.findFirstOrThrow({ where: { packageId: box.id } })).toMatchObject(
        {
          quantity: 2,
          qaVerifiedQuantity: 0,
          qaVerifiedAt: null,
        },
      );
      expect(await db.package.findUniqueOrThrow({ where: { id: box.id } })).toMatchObject({
        boxConfirmedAt: null,
        ratesStatus: "STALE",
      });
      // Only the order that moved gets a stage event.
      const events = await db.orderStageEvent.findMany();
      expect(events.map((e) => [e.orderId, e.fromStatus, e.toStatus, e.reason])).toEqual([
        [packing.id, "PACKING", "PENDING", reason],
      ]);
      const audit = await db.auditEvent.findFirstOrThrow({
        where: { orderId: packing.id, action: "order.combine" },
      });
      expect(audit.before).toMatchObject({ status: "PACKING" });
      expect(audit.after).toMatchObject({ status: "PENDING" });
    });

    it("moves a member's packages to the lead, renumbered, in the zone's stage order", async () => {
      const actor = await admin();
      const { order: lead } = await createOrder(db, {
        status: "READY",
        orderedAt: minutesAgo(60),
        shippingAddress: address,
        lines: [{ pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }] }],
      });
      const { order: qa, packages } = await createOrder(db, {
        status: "QA",
        orderedAt: minutesAgo(30),
        shippingAddress: address,
        lines: [{ pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }] }],
      });

      await combine(actor, [lead, qa]);

      for (const id of [lead.id, qa.id]) expect((await row(id)).status).toBe("QA");
      expect(await db.package.findUniqueOrThrow({ where: { id: packages[0]?.id } })).toMatchObject({
        orderId: lead.id,
        number: 2,
      });
    });

    it("drops the member's rate sets with the boxes that leave it", async () => {
      const actor = await admin();
      const { order: lead } = await createOrder(db, {
        status: "READY",
        orderedAt: minutesAgo(60),
        shippingAddress: address,
        lines: [{ pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }] }],
      });
      const { order: qa, packages } = await createOrder(db, {
        status: "QA",
        orderedAt: minutesAgo(30),
        shippingAddress: address,
        lines: [{ pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }], rates: [{ selected: true }] }],
      });
      expect(await db.rateSet.count({ where: { orderId: qa.id } })).toBe(1);

      await combine(actor, [lead, qa]);

      // Set "1" of the member would otherwise still hold the box now numbered 2 on the lead.
      expect(await db.rateSet.count({ where: { orderId: qa.id } })).toBe(0);
      expect(
        await db.rateSetPackage.count({ where: { packageId: packages[0]?.id as string } }),
      ).toBe(0);
    });

    it("adds a Pending order to a group in Packing: the group goes back to Pending", async () => {
      const actor = await admin();
      const a = await pending({ status: "PACKING", orderedAt: minutesAgo(60) });
      const b = await pending({ status: "PACKING", orderedAt: minutesAgo(50) });
      const view = await combine(actor, [a, b]);
      expect((await row(a.id)).status).toBe("PACKING");
      const c = await pending();

      await combine(actor, [c], { group: view });
      for (const o of [a, b, c]) expect((await row(o.id)).status).toBe("PENDING");
    });

    it("refuses an order whose label is still live, and allows it once voided", async () => {
      const actor = await admin();
      const a = await pending();
      const { order: b, packages } = await createOrder(db, {
        status: "READY",
        shippingAddress: address,
        lines: [{ quantity: 1, pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }], label: "ACTIVE" }],
      });
      await expect(combine(actor, [a, b])).rejects.toMatchObject({
        messageKey: "errors.combine.labelBought",
      });
      await db.shippingLabel.updateMany({
        where: { packages: { some: { packageId: packages[0]?.id as string } } },
        data: { status: "VOIDED" },
      });
      await combine(actor, [a, b]);
      expect(await row(b.id)).toMatchObject({ status: "PENDING" });
    });
  });

  it("reads live labels through link rows, and moves a dead label's order with its boxes", async () => {
    const actor = await admin();
    const a = await pending({ orderedAt: minutesAgo(60) });
    const { order: b, packages } = await createOrder(db, {
      status: "PENDING",
      shippingAddress: address,
      orderedAt: minutesAgo(10),
      packages: [{}, {}],
    });
    const label = await createLinkedLabel(db, {
      orderId: b.id,
      packageIds: packages.map((p) => p.id),
    });
    await expect(combine(actor, [a, b])).rejects.toMatchObject({
      messageKey: "errors.combine.labelBought",
    });

    await db.shippingLabel.update({ where: { id: label.id }, data: { status: "VOIDED" } });
    await combine(actor, [a, b]);
    expect(await db.shippingLabel.findUniqueOrThrow({ where: { id: label.id } })).toMatchObject({
      orderId: a.id,
    });
  });

  it("is forbidden for every role but Admin", async () => {
    const a = await pending();
    const b = await pending();
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "SCHEDULER", "REPORTS"] as const) {
      const actor = await createActor(db, [role]);
      await expect(combine(actor, [a, b])).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    expect(await db.orderGroup.count()).toBe(0);
  });

  describe("refuses", () => {
    async function refused(
      orders: { id: string; version: number }[],
      messageKey: string,
      kind = "CONFLICT",
      untouched = orders,
    ) {
      await expect(combine(await admin(), orders)).rejects.toMatchObject({ kind, messageKey });
      expect(await db.orderGroup.count()).toBe(0);
      for (const order of untouched) {
        expect(await row(order.id)).toMatchObject({ groupId: null, version: order.version });
      }
    }

    it("orders to different addresses", async () => {
      const a = await pending();
      const b = await pending({ shippingAddress: { ...address, address2: "Apt 5" } });
      await refused([a, b], "errors.combine.addressMismatch");
    });

    it("an order without a street, even with another one like it", async () => {
      const noStreet = { name: "Ana Pérez", city: "Austin" };
      const a = await pending({ shippingAddress: noStreet });
      const b = await pending({ shippingAddress: noStreet });
      await refused([a, b], "errors.combine.addressMismatch");
    });

    it("orders in different zones", async () => {
      const other = await db.zone.create({
        data: {
          name: "Cold",
          position: 1,
          stageOrder: "PICK_PACK_QA",
          shippingMode: "CARRIER_LABELS",
        },
      });
      const a = await pending();
      const b = await pending({ zoneId: other.id });
      await refused([a, b], "errors.combine.zoneMismatch");
    });

    it("orders in a freight zone", async () => {
      const freight = await db.zone.create({
        data: { name: "Freight", position: 1, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
      });
      const a = await pending({ zoneId: freight.id });
      const b = await pending({ zoneId: freight.id });
      await refused([a, b], "errors.combine.freightZone");
    });

    it.each([
      ["on hold", { status: "ON_HOLD", heldFromStatus: "PENDING", holdReason: "x" }],
      ["completed", { status: "COMPLETED" }],
      ["cancelled", { status: "CANCELLED" }],
    ] as const)("an order that is %s", async (_, spec) => {
      const a = await pending();
      const b = await pending(spec);
      await refused([a, b], "errors.combine.notCombinable");
    });

    it("an order already in a group", async () => {
      const actor = await admin();
      const a = await pending();
      const b = await pending();
      await combine(actor, [a, b]);
      const c = await pending();
      const grouped = await row(a.id);
      await expect(combine(actor, [grouped, c])).rejects.toMatchObject({
        kind: "CONFLICT",
        messageKey: "errors.combine.notCombinable",
      });
      expect(await row(c.id)).toMatchObject({ groupId: null, version: c.version });
    });

    it("an order with a live label", async () => {
      const a = await pending();
      const { order: b } = await createOrder(db, {
        status: "PENDING",
        shippingAddress: address,
        lines: [{ quantity: 1, pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 1 }], label: "ACTIVE" }],
      });
      await refused([a, b], "errors.combine.labelBought");
    });

    it("more than 10 orders", async () => {
      const orders = [];
      for (let i = 0; i < 11; i++) orders.push(await pending());
      await refused(orders, "errors.combine.tooMany");
    });

    it("fewer than two orders, or one twice", async () => {
      const a = await pending();
      await refused([a], "errors.validation", "BAD_REQUEST");
      await refused([a, a], "errors.validation", "BAD_REQUEST");
    });

    it("a blank reason", async () => {
      const a = await pending();
      const b = await pending();
      await expect(combine(await admin(), [a, b], { reason: "  " })).rejects.toMatchObject({
        kind: "BAD_REQUEST",
        messageKey: "errors.validation",
      });
    });

    it("a stale version", async () => {
      const a = await pending();
      const b = await pending();
      await refused([a, { ...b, version: b.version - 1 }], "errors.workflow.stale", "CONFLICT", [
        a,
        b,
      ]);
    });

    it("an order that doesn't exist", async () => {
      const a = await pending();
      const missing = { id: crypto.randomUUID(), version: 1 };
      await refused([a, missing], "errors.notFound", "NOT_FOUND", [a]);
    });
  });
});
