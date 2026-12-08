import type { Db, Order, WorkflowStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { type BuiltOrder, createOrder, type LineSpec } from "../../test/factories";
import { createLinkedLabel, onBox } from "../../test/labels";
import type { Actor } from "../permissions";
import { splitGroup, splitOrder } from "./split";

// SPEC-combined-orders "Splitting" (#269): an order leaves its combined order any time before a
// label. Its units come out of the shared boxes, it lands where its picking stands, and the rest
// goes back to Packing if its boxes were checked. One member left dissolves the group.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const reason = "Customer wants it sooner";
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const groupRow = (id: string) => db.orderGroup.findUniqueOrThrow({ where: { id } });
const admin = () => createActor(db, ["ADMIN"]);
const picked = (l: LineSpec = {}): LineSpec => ({ pickStatus: "PICKED", ...l });

type Spec = { number: string; lines: LineSpec[] };

/**
 * A combined order in `status`, the first order leading. Every member's units are packed into one
 * box on the lead, QA-verified and confirmed, weighed, with rates fetched: what a split must undo.
 */
async function group(status: WorkflowStatus, specs: Spec[], { pack = true } = {}) {
  const creator = await admin();
  const built: BuiltOrder[] = [];
  for (const [i, spec] of specs.entries()) {
    built.push(
      await createOrder(db, {
        status,
        number: spec.number,
        orderedAt: minutesAgo(60 - i * 10),
        lines: spec.lines,
      }),
    );
  }
  const lead = built[0];
  if (!lead || !creator.userId) throw new Error("fixture");
  const g = await db.orderGroup.create({
    data: { leadOrderId: lead.order.id, createdById: creator.userId },
  });
  await db.order.updateMany({
    where: { id: { in: built.map((b) => b.order.id) } },
    data: { groupId: g.id },
  });
  const box = await db.package.create({
    data: {
      orderId: lead.order.id,
      number: 1,
      weightOz: 40,
      ratesStatus: "READY",
      boxConfirmedAt: new Date(),
      boxConfirmedById: creator.userId,
    },
  });
  if (pack) {
    for (const b of built) {
      for (const item of b.items) {
        if (item.pickedQuantity === 0) continue;
        await db.packageItem.create({
          data: {
            packageId: box.id,
            orderItemId: item.id,
            quantity: item.pickedQuantity,
            qaVerifiedQuantity: item.pickedQuantity,
            qaVerifiedAt: new Date(),
          },
        });
      }
    }
  }
  const orders = await Promise.all(built.map((b) => row(b.order.id)));
  return { group: g, built, orders, box };
}

const split = (actor: Actor, g: { id: string; version: number }, order: Order) =>
  splitOrder(db, actor, { groupId: g.id, orderId: order.id, expectedVersion: g.version, reason });

describe("splitOrder", () => {
  it("takes the order's units out of the box, sends the rest back to Packing, and dissolves a pair", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
      box,
      built,
    } = await group("QA", [
      { number: "1234", lines: [picked({ quantity: 2 })] },
      { number: "1240", lines: [picked()] },
    ]);
    if (!lead || !member) throw new Error("fixture");

    const view = await split(actor, g, member);

    expect(view.dissolvedAt).not.toBeNull();
    expect(await groupRow(g.id)).toMatchObject({ version: g.version + 1, leadOrderId: lead.id });
    // Every line of #1240 was picked: it goes on to Packing, alone.
    expect(await row(member.id)).toMatchObject({
      groupId: null,
      status: "PACKING",
      claimedById: null,
      version: member.version + 1,
    });
    // The box was checked in QA, and its contents changed: back to Packing.
    expect(await row(lead.id)).toMatchObject({ groupId: null, status: "PACKING" });

    const items = await db.packageItem.findMany({ where: { packageId: box.id } });
    expect(items.map((i) => i.orderItemId)).toEqual([built[0]?.items[0]?.id]);
    expect(items[0]).toMatchObject({ qaVerifiedQuantity: 0, qaVerifiedAt: null });
    expect(await db.package.findUniqueOrThrow({ where: { id: box.id } })).toMatchObject({
      weightStale: true,
      boxConfirmedAt: null,
      ratesStatus: "STALE",
    });

    const events = await db.orderStageEvent.findMany({ orderBy: { orderId: "asc" } });
    expect(events.map((e) => [e.orderId, e.fromStatus, e.toStatus, e.reason])).toEqual(
      [
        [lead.id, "QA", "PACKING", reason],
        [member.id, "QA", "PACKING", reason],
      ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });

  it("keeps a group of three, which stays where it is", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member, third],
    } = await group(
      "PICKING",
      [
        { number: "1234", lines: [picked()] },
        // Nothing picked yet: Pending once it leaves.
        { number: "1240", lines: [{ quantity: 2 }] },
        { number: "1251", lines: [{ quantity: 1 }] },
      ],
      { pack: false },
    );
    if (!lead || !member || !third) throw new Error("fixture");
    await db.order.updateMany({
      where: { groupId: g.id },
      data: { claimedById: actor.userId, claimedAt: new Date() },
    });

    const view = await split(actor, g, member);

    expect(view.dissolvedAt).toBeNull();
    expect(view.members.map((m) => m.number)).toEqual(["1234", "1251"]);
    expect(await row(member.id)).toMatchObject({ groupId: null, status: "PENDING" });
    // The others keep working: same stage, same claim.
    for (const o of [lead, third]) {
      expect(await row(o.id)).toMatchObject({
        groupId: g.id,
        status: "PICKING",
        claimedById: actor.userId,
        version: o.version + 1,
      });
    }
  });

  it("lands a partly picked order in Picking", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [, member],
    } = await group("PACKING", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked(), { quantity: 1 }] },
    ]);
    if (!member) throw new Error("fixture");

    await split(actor, g, member);
    expect(await row(member.id)).toMatchObject({ status: "PICKING", groupId: null });
  });

  it("deletes a box the order's units leave empty", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
      built,
    } = await group(
      "PACKING",
      [
        { number: "1234", lines: [picked()] },
        { number: "1240", lines: [picked()] },
      ],
      { pack: false },
    );
    if (!lead || !member) throw new Error("fixture");
    const own = await db.package.create({ data: { orderId: lead.id, number: 2 } });
    await db.packageItem.create({
      data: { packageId: own.id, orderItemId: built[1]?.items[0]?.id as string, quantity: 1 },
    });

    await split(actor, g, member);
    expect(await db.package.findUnique({ where: { id: own.id } })).toBeNull();
  });

  it("hands lead and boxes to the next-earliest order when the lead leaves", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, second, third],
      box,
      built,
    } = await group("PACKING", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked()] },
      { number: "1251", lines: [picked()] },
    ]);
    if (!lead || !second || !third) throw new Error("fixture");

    const view = await split(actor, g, lead);

    expect(view.leadOrderId).toBe(second.id);
    expect(await groupRow(g.id)).toMatchObject({ leadOrderId: second.id, dissolvedAt: null });
    expect(await db.package.findUniqueOrThrow({ where: { id: box.id } })).toMatchObject({
      orderId: second.id,
      number: 1,
    });
    const left = await db.packageItem.findMany({ where: { packageId: box.id } });
    expect(left.map((i) => i.orderItemId).toSorted()).toEqual(
      [built[1]?.items[0]?.id, built[2]?.items[0]?.id].toSorted(),
    );
    expect(await row(lead.id)).toMatchObject({ groupId: null, status: "PACKING" });
  });

  it("refuses while a live label exists, and allows it once the label is voided", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
      box,
    } = await group("READY", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked()] },
    ]);
    if (!lead || !member) throw new Error("fixture");
    const label = await db.shippingLabel.create({
      data: {
        ...(await onBox(db, box.id)),
        status: "ACTIVE",
        provider: "SHIPSTATION",
        idempotencyKey: `label-${crypto.randomUUID()}`,
        carrierCode: "usps",
        serviceCode: "usps_ground_advantage",
        currency: "USD",
      },
    });

    await expect(split(actor, g, member)).rejects.toMatchObject({
      messageKey: "errors.combine.labelBought",
      params: { number: "1234" },
    });
    expect(await row(member.id)).toMatchObject({ groupId: g.id, version: member.version });

    await db.shippingLabel.update({ where: { id: label.id }, data: { status: "VOIDED" } });
    await split(actor, g, member);
    expect(await row(member.id)).toMatchObject({ groupId: null, status: "PACKING" });
    expect(await row(lead.id)).toMatchObject({ status: "PACKING" });
  });

  it("counts a live multi-box label through its link rows", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
      box,
    } = await group("READY", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked()] },
    ]);
    if (!lead || !member) throw new Error("fixture");
    const spare = await db.package.create({ data: { orderId: lead.id, number: 2 } });
    await createLinkedLabel(db, { orderId: lead.id, packageIds: [spare.id, box.id] });

    await expect(split(actor, g, member)).rejects.toMatchObject({
      messageKey: "errors.combine.labelBought",
    });
  });

  it("discards, never deletes, an emptied box a dead multi-box label covers", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
    } = await group("PACKING", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked()] },
    ]);
    if (!lead || !member) throw new Error("fixture");
    // Box 2 holds only the member's unit; a voided label covered it as its second box.
    const memberItem = await db.orderItem.findFirstOrThrow({ where: { orderId: member.id } });
    const box2 = await db.package.create({ data: { orderId: lead.id, number: 2 } });
    await db.packageItem.updateMany({
      where: { orderItemId: memberItem.id },
      data: { packageId: box2.id },
    });
    const box1 = await db.package.findFirstOrThrow({ where: { orderId: lead.id, number: 1 } });
    await createLinkedLabel(db, {
      orderId: lead.id,
      packageIds: [box1.id, box2.id],
      status: "VOIDED",
    });

    await split(actor, g, member);
    expect(await db.package.findUnique({ where: { id: box2.id } })).toMatchObject({
      discardedAt: expect.any(Date),
    });
  });

  it("keeps a held group held, each order resuming where it lands", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member],
    } = await group("QA", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [{ quantity: 1 }] },
    ]);
    if (!lead || !member) throw new Error("fixture");
    await db.order.updateMany({
      where: { groupId: g.id },
      data: { status: "ON_HOLD", heldFromStatus: "QA", holdReason: "Address check" },
    });

    await split(actor, g, await row(member.id));

    expect(await row(member.id)).toMatchObject({
      status: "ON_HOLD",
      heldFromStatus: "PENDING",
      groupId: null,
    });
    expect(await row(lead.id)).toMatchObject({ status: "ON_HOLD", heldFromStatus: "PACKING" });
  });

  it("writes an audit row and an activity entry on each member", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member, third],
    } = await group("PENDING", [
      { number: "1234", lines: [{}] },
      { number: "1240", lines: [{}] },
      { number: "1251", lines: [{}] },
    ]);
    if (!lead || !member || !third) throw new Error("fixture");

    await split(actor, g, member);

    const leaving = await db.auditEvent.findFirstOrThrow({
      where: { orderId: member.id, action: "order.split" },
    });
    expect(leaving.after).toMatchObject({ groupId: null, splitFrom: ["1234", "1251"], reason });
    for (const o of [lead, third]) {
      const audit = await db.auditEvent.findFirstOrThrow({
        where: { orderId: o.id, action: "order.memberSplit" },
      });
      expect(audit.after).toMatchObject({ groupId: g.id, splitFrom: ["1240"], reason });
      const { entries } = await fullActivity(db, actor, { id: o.id });
      expect(entries.find((e) => e.action === "order.memberSplit")).toMatchObject({
        category: "status",
        params: { numbers: "#1240", reason },
      });
    }
    const { entries } = await fullActivity(db, actor, { id: member.id });
    expect(entries.find((e) => e.action === "order.split")).toMatchObject({
      params: { numbers: "#1234, #1251", reason },
    });
  });

  it("refuses a stale group version, another group, and a blank reason", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [, member],
    } = await group("PENDING", [
      { number: "1234", lines: [{}] },
      { number: "1240", lines: [{}] },
    ]);
    if (!member) throw new Error("fixture");
    await expect(split(actor, { ...g, version: g.version + 1 }, member)).rejects.toMatchObject({
      messageKey: "errors.workflow.stale",
    });
    const alone = (await createOrder(db, { status: "PENDING" })).order;
    await expect(split(actor, g, alone)).rejects.toMatchObject({
      messageKey: "errors.workflow.stale",
    });
    await expect(
      splitOrder(db, actor, {
        groupId: g.id,
        orderId: member.id,
        expectedVersion: g.version,
        reason: " ",
      }),
    ).rejects.toMatchObject({ messageKey: "errors.validation" });
  });

  it("is forbidden for every role but Admin", async () => {
    const {
      group: g,
      orders: [, member],
    } = await group("PENDING", [
      { number: "1234", lines: [{}] },
      { number: "1240", lines: [{}] },
    ]);
    if (!member) throw new Error("fixture");
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "SCHEDULER", "REPORTS"] as const) {
      const actor = await createActor(db, [role]);
      await expect(split(actor, g, member)).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(
        splitGroup(db, actor, { groupId: g.id, expectedVersion: g.version, reason }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    expect(await row(member.id)).toMatchObject({ groupId: g.id });
  });
});

describe("splitGroup", () => {
  it("dissolves the group, each order landing where its picking stands", async () => {
    const actor = await admin();
    const {
      group: g,
      orders: [lead, member, third],
      box,
    } = await group("PICKING", [
      { number: "1234", lines: [picked()] },
      { number: "1240", lines: [picked(), { quantity: 1 }] },
      { number: "1251", lines: [{ quantity: 1 }] },
    ]);
    if (!lead || !member || !third) throw new Error("fixture");

    const view = await splitGroup(db, actor, {
      groupId: g.id,
      expectedVersion: g.version,
      reason,
    });

    expect(view.dissolvedAt).not.toBeNull();
    // Its page still lists the orders it held.
    expect(view.members.map((m) => m.number)).toEqual(["1234", "1240", "1251"]);
    expect(await row(lead.id)).toMatchObject({ groupId: null, status: "PACKING" });
    expect(await row(member.id)).toMatchObject({ groupId: null, status: "PICKING" });
    expect(await row(third.id)).toMatchObject({ groupId: null, status: "PENDING" });
    // The box stays with the lead, holding only its own units.
    const items = await db.packageItem.findMany({
      where: { packageId: box.id },
      include: { orderItem: { select: { orderId: true } } },
    });
    expect(items.map((i) => i.orderItem.orderId)).toEqual([lead.id]);
    for (const o of [lead, member, third]) {
      expect(await db.auditEvent.count({ where: { orderId: o.id, action: "order.split" } })).toBe(
        1,
      );
    }
  });

  it("refuses a stale or dissolved group", async () => {
    const actor = await admin();
    const { group: g } = await group("PENDING", [
      { number: "1234", lines: [{}] },
      { number: "1240", lines: [{}] },
    ]);
    await expect(
      splitGroup(db, actor, { groupId: g.id, expectedVersion: g.version + 1, reason }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });
    await splitGroup(db, actor, { groupId: g.id, expectedVersion: g.version, reason });
    await expect(
      splitGroup(db, actor, { groupId: g.id, expectedVersion: g.version + 1, reason }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });
  });
});
