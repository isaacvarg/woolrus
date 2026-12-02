import type { Db, Order } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder, type LineSpec } from "../../test/factories";
import { completeBatchMembers, removeFromBatch } from "../picking/batch-complete";
import { scanBatch } from "../picking/batch-scan";
import { createBatch, getBatch } from "../picking/batches";
import { getBatchSuggestions } from "../picking/queries";
import { pickLine } from "../picking/service";
import { splitOrder } from "./split";

// SPEC-combined-orders "Queues and lists", batch picking (#271): a combined order is one slot (one
// tote) in a batch. Each member is still a batch row, sharing the slot; criterion 17.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
let keys = 0;
const key = () => `combined-batch-${++keys}`;
const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

const tee: LineSpec = { name: "Tee", sku: "TEE-1", quantity: 2, barcode: "111" };

/** Pending #1234 (lead) and #1240 combined, both wanting 2 × Tee; #1240 also wants a Mug. */
async function pendingGroup() {
  const admin = await createActor(db, ["ADMIN"]);
  const lead = await createOrder(db, { number: "1234", orderedAt: minutesAgo(90), lines: [tee] });
  const leadTee = lead.items[0] as NonNullable<(typeof lead.items)[number]>;
  const member = await createOrder(db, {
    number: "1240",
    orderedAt: minutesAgo(30),
    lines: [
      { quantity: 2, sameAs: leadTee },
      { name: "Mug", sku: "MUG-1" },
    ],
  });
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.order.id, createdById: admin.userId as string },
  });
  await db.order.updateMany({
    where: { id: { in: [lead.order.id, member.order.id] } },
    data: { groupId: group.id },
  });
  return { lead, member, groupId: group.id };
}

const ref = (o: Order) => ({ id: o.id, expectedVersion: o.version });

/** A batch of the group (by its lead, as the queue lists it) and one order alone, older than both. */
async function groupBatch() {
  const picker = await createActor(db, ["PICKER"]);
  const alone = await createOrder(db, {
    number: "1200",
    orderedAt: minutesAgo(120),
    lines: [{ name: "Scarf", sku: "SCARF-1" }],
  });
  const group = await pendingGroup();
  const batch = await createBatch(db, picker, {
    orders: [ref(group.lead.order), ref(alone.order)],
    idempotencyKey: key(),
  });
  return { picker, alone, ...group, batch };
}

describe("adding a combined order to a batch", () => {
  it("adds every member, sharing one slot, and begins picking the group", async () => {
    const { picker, alone, lead, member, batch } = await groupBatch();

    expect(batch.members.map((m) => [m.slot, m.number, m.state])).toEqual([
      [1, "1200", "live"],
      [2, "1234", "live"],
      [2, "1240", "live"],
    ]);
    for (const o of [alone.order, lead.order, member.order]) {
      expect(await orderRow(o.id)).toMatchObject({ status: "PICKING", claimedById: picker.userId });
    }
    expect(await db.orderStageEvent.count({ where: { toStatus: "PICKING" } })).toBe(3);
  });

  it("counts the group as one order against the batch's size", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { lead, member } = await pendingGroup();

    // Both members of one group are one slot: fewer than the two a batch needs.
    await expect(
      createBatch(db, picker, {
        orders: [ref(lead.order), ref(member.order)],
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ messageKey: "errors.validation" });
  });
});

describe("the slot constraint", () => {
  it("refuses two unrelated orders in one slot, and lets a group's members share one", async () => {
    const { alone, batch } = await groupBatch();
    const other = await createOrder(db, { number: "1300" });

    // The group already shares slot 2.
    expect(
      await db.pickBatchOrder.count({ where: { batchId: batch.id, slot: 2, removedAt: null } }),
    ).toBe(2);
    await expect(
      db.pickBatchOrder.create({ data: { batchId: batch.id, orderId: other.order.id, slot: 1 } }),
    ).rejects.toThrow(/pick_batch_orders_slot_group/);
    await expect(
      db.pickBatchOrder.update({
        where: { batchId_orderId: { batchId: batch.id, orderId: alone.order.id } },
        data: { slot: 2 },
      }),
    ).rejects.toThrow(/pick_batch_orders_slot_group/);
  });
});

describe("picking a combined order in a batch", () => {
  it("shows one chip per product for the group's slot, with the aggregated line", async () => {
    const { lead, member, batch } = await groupBatch();

    const teeGroup = batch.groups.find((g) => g.name === "Tee");
    expect(teeGroup?.quantity).toBe(4);
    expect(teeGroup?.chips).toHaveLength(1);
    expect(teeGroup?.chips[0]).toMatchObject({
      slot: 2,
      orderId: lead.order.id,
      number: "1234",
      line: {
        id: lead.items[0]?.id,
        quantity: 4,
        parts: [
          { orderId: lead.order.id, number: "1234", quantity: 2 },
          { orderId: member.order.id, number: "1240", quantity: 2 },
        ],
      },
    });
    expect(batch.groups.find((g) => g.name === "Mug")?.chips[0]).toMatchObject({
      slot: 2,
      line: { id: member.items[1]?.id, quantity: 1 },
    });
  });

  it("tapping the group's chip fills every member line of it", async () => {
    const { picker, lead, member, batch } = await groupBatch();
    const chip = batch.groups.find((g) => g.name === "Tee")?.chips[0];

    await pickLine(db, picker, { itemId: chip?.line.id as string, quantity: 4 });

    const after = await getBatch(db, picker, { id: batch.id });
    const teeGroup = after.groups.find((g) => g.name === "Tee");
    expect(teeGroup?.remaining).toBe(0);
    expect(teeGroup?.chips[0]?.line).toMatchObject({ pickedQuantity: 4, pickStatus: "PICKED" });
    for (const id of [lead.items[0]?.id, member.items[0]?.id]) {
      expect(await db.orderItem.findUniqueOrThrow({ where: { id } })).toMatchObject({
        pickedQuantity: 2,
      });
    }
  });

  it("a scan fills the group's slot lead first", async () => {
    const { picker, lead, member, batch } = await groupBatch();

    const first = await scanBatch(db, picker, { batchId: batch.id, code: "111", scanId: key() });
    expect(first).toMatchObject({ slot: 2, orderId: lead.order.id });
    await scanBatch(db, picker, { batchId: batch.id, code: "111", scanId: key() });
    const third = await scanBatch(db, picker, { batchId: batch.id, code: "111", scanId: key() });
    expect(third).toMatchObject({ slot: 2, orderId: member.order.id });
  });

  it("completing either member completes the group, and both report moved", async () => {
    const { picker, lead, member, batch } = await groupBatch();
    for (const item of [...lead.items, ...member.items]) {
      await db.orderItem.update({
        where: { id: item.id },
        data: { pickStatus: "PICKED", pickedQuantity: item.quantity },
      });
    }
    const members = batch.members.filter((m) => m.slot === 2);

    const { results } = await completeBatchMembers(db, picker, {
      id: batch.id,
      orders: members.map((m) => ({ id: m.orderId, expectedVersion: m.version })),
    });

    expect(results).toEqual([
      { orderId: lead.order.id, moved: true },
      { orderId: member.order.id, moved: true },
    ]);
    for (const o of [lead.order, member.order]) {
      expect((await orderRow(o.id)).status).toBe("PACKING");
    }
    expect(await db.orderStageEvent.count({ where: { toStatus: "PACKING" } })).toBe(2);
  });

  it("a member split out of its group in the batch doesn't take its old slot-mate's outcome", async () => {
    const { picker, lead, member, groupId, batch } = await groupBatch();
    // The lead is fully picked; the member's Mug isn't.
    for (const item of [...lead.items, member.items[0]]) {
      if (!item) continue;
      await db.orderItem.update({
        where: { id: item.id },
        data: { pickStatus: "PICKED", pickedQuantity: item.quantity },
      });
    }
    const admin = await createActor(db, ["ADMIN"]);
    const { version } = await db.orderGroup.findUniqueOrThrow({ where: { id: groupId } });
    await splitOrder(db, admin, {
      groupId,
      orderId: member.order.id,
      reason: "Customer asked",
      expectedVersion: version,
    });
    const [a, b] = [await orderRow(lead.order.id), await orderRow(member.order.id)];

    const { results } = await completeBatchMembers(db, picker, {
      id: batch.id,
      orders: [
        { id: a.id, expectedVersion: a.version },
        { id: b.id, expectedVersion: b.version },
      ],
    });

    expect(results[0]).toEqual({ orderId: a.id, moved: true });
    expect(results[1]).toMatchObject({ orderId: b.id, moved: false });
    expect((await orderRow(b.id)).status).toBe("PICKING");
  });

  it("removing a member removes its whole slot", async () => {
    const { picker, member, batch } = await groupBatch();

    const after = await removeFromBatch(db, picker, { id: batch.id, orderId: member.order.id });

    expect(after.members.map((m) => [m.slot, m.state])).toEqual([
      [1, "live"],
      [2, "removed"],
      [2, "removed"],
    ]);
  });
});

describe("suggested batches", () => {
  it("count a combined order as one order, with every member's lines", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const zoneId = await standardZoneId(db);
    const { lead } = await pendingGroup();
    await createOrder(db, {
      number: "1300",
      orderedAt: minutesAgo(10),
      lines: [{ quantity: 2, sameAs: lead.items[0] as NonNullable<(typeof lead.items)[number]> }],
    });

    const { suggestions } = await getBatchSuggestions(db, picker, { zoneId });

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.orders.map((o) => o.number)).toEqual(["1234", "1300"]);
    expect(suggestions[0]?.orders[0]).toMatchObject({
      id: lead.order.id,
      version: lead.order.version,
    });
    // 2 + 2 Tees and a Mug on the group, 2 Tees on #1300.
    expect(suggestions[0]?.units).toBe(7);
    expect(suggestions[0]?.shared[0]).toMatchObject({ name: "Tee", orders: 2, units: 6 });
  });
});
