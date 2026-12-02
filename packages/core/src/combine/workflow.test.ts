import type { Db, Order } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { completePick } from "../picking/complete";
import { claim, claimMany, release, takeOver, touchClaim } from "../workflow/claims";
import { listQueue, queueCounts } from "../workflow/queries";
import {
  beginPicking,
  cancel,
  completePacking,
  completePicking,
  completeQa,
  forceStatus,
  hold,
  resume,
  transition,
} from "../workflow/service";

// SPEC-combined-orders "Group-aware workflow" and "Queues and lists" (#264): a combined order
// moves through the workflow as one unit and shows on the floor as one row.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

/** Puts the orders in one live combined order, the first as lead, as `combineOrders` leaves them. */
async function combined(
  orders: Order[],
): Promise<{ groupId: string; lead: Order; orders: Order[] }> {
  const admin = await createActor(db, ["ADMIN"]);
  const [lead] = orders;
  if (!lead || !admin.userId) throw new Error("combined: no orders");
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.userId },
  });
  await db.order.updateMany({
    where: { id: { in: orders.map((o) => o.id) } },
    data: { groupId: group.id },
  });
  return { groupId: group.id, lead, orders };
}

const order = (spec: OrderSpec = {}) => createOrder(db, spec).then((b) => b.order);

/** Two Pending orders combined: #1234 (lead, older) and #1240. */
async function pendingPair(extra: { lead?: OrderSpec; member?: OrderSpec } = {}) {
  const lead = await order({ number: "1234", orderedAt: minutesAgo(60), ...extra.lead });
  const member = await order({ number: "1240", orderedAt: minutesAgo(10), ...extra.member });
  return { ...(await combined([lead, member])), member };
}

describe("transition on a combined order", () => {
  it("moves every member, with a stage event and an audit row each, and bumps the group", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { groupId, lead, member } = await pendingPair();

    const moved = await beginPicking(db, picker, { orderId: member.id, expectedVersion: 1 });

    expect(moved).toMatchObject({ id: member.id, status: "PICKING", version: 2 });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({
        status: "PICKING",
        version: 2,
        claimedById: picker.userId,
      });
      expect(await db.orderStageEvent.findMany({ where: { orderId: id } })).toMatchObject([
        { fromStatus: "PENDING", toStatus: "PICKING", actorId: picker.userId },
      ]);
      expect(await db.auditEvent.findMany({ where: { orderId: id } })).toMatchObject([
        { action: "order.beginPicking", after: expect.objectContaining({ groupId }) },
      ]);
    }
    expect(await db.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).toMatchObject({
      version: 2,
    });
  });

  it("checks the group's version when the screen sends it, and the order's otherwise", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { lead } = await pendingPair();

    await expect(
      beginPicking(db, picker, { orderId: lead.id, expectedVersion: 7 }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });

    await expect(
      db.$transaction((tx) =>
        transition(tx, picker, {
          orderId: lead.id,
          expectedVersion: 1,
          expectedGroupVersion: 2,
          to: "PICKING",
          kind: "beginPicking",
        }),
      ),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });
    const moved = await db.$transaction((tx) =>
      transition(tx, picker, {
        orderId: lead.id,
        expectedVersion: 99,
        expectedGroupVersion: 1,
        to: "PICKING",
        kind: "beginPicking",
      }),
    );
    expect(moved.status).toBe("PICKING");
  });

  it("checks the picked gate against every member's lines", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const claimed = {
      status: "PICKING" as const,
      claimedById: picker.userId,
      claimedAt: new Date(),
    };
    const { lead, member } = await pendingPair({
      lead: { ...claimed, lines: [{ name: "Tee", pickStatus: "PICKED" }] },
      member: { ...claimed, lines: [{ name: "Mug", pickStatus: "PENDING" }] },
    });

    await expect(
      completePicking(db, picker, { orderId: lead.id, expectedVersion: 1 }),
    ).rejects.toMatchObject({
      messageKey: "errors.workflow.gateFailed",
      unmet: [{ messageKey: "errors.workflow.gate.lineNotPicked", params: { line: "Mug" } }],
    });
    expect((await row(member.id)).status).toBe("PICKING");

    await db.orderItem.updateMany({
      where: { orderId: member.id },
      data: { pickStatus: "PICKED", pickedQuantity: 1 },
    });
    await completePicking(db, picker, { orderId: lead.id, expectedVersion: 1 });
    expect((await row(member.id)).status).toBe("PACKING");
  });

  it("is blocked by an open critical issue on any member", async () => {
    const qa = await createActor(db, ["QA"]);
    const claimed = { status: "QA" as const, claimedById: qa.userId, claimedAt: new Date() };
    const lead = await createOrder(db, {
      ...claimed,
      number: "1234",
      orderedAt: minutesAgo(60),
      lines: [{ name: "Tee", pickStatus: "PICKED" }],
      packages: [
        {
          items: [{ line: 0, quantity: 1, verified: true }],
          rates: [{ selected: true }],
          label: "ACTIVE",
        },
      ],
    });
    const member = await createOrder(db, {
      ...claimed,
      number: "1240",
      lines: [{ name: "Mug", pickStatus: "PICKED" }],
    });
    const [box] = lead.packages;
    const [mug] = member.items;
    if (!box || !mug) throw new Error("fixture");
    await db.packageItem.create({
      data: {
        packageId: box.id,
        orderItemId: mug.id,
        quantity: 1,
        qaVerifiedAt: new Date(),
        qaVerifiedQuantity: 1,
      },
    });
    await combined([lead.order, member.order]);
    await db.qualityIssue.create({
      data: {
        orderId: member.order.id,
        type: "DAMAGED_ITEM",
        severity: "CRITICAL",
        description: "Jar arrived cracked",
        discoveredStage: "QA",
      },
    });

    await expect(
      completeQa(db, qa, { orderId: lead.order.id, expectedVersion: 1 }),
    ).rejects.toMatchObject({
      unmet: [{ messageKey: "errors.workflow.gate.criticalIssueOpen", params: { count: 1 } }],
    });
    await db.qualityIssue.updateMany({ data: { status: "RESOLVED" } });
    await completeQa(db, qa, { orderId: lead.order.id, expectedVersion: 1 });
    expect((await row(member.order.id)).status).toBe("READY");
  });

  it("checks the packed gate over the lead's packages and every member's lines", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const claimed = {
      status: "PACKING" as const,
      claimedById: packer.userId,
      claimedAt: new Date(),
    };
    const lead = await createOrder(db, {
      ...claimed,
      number: "1234",
      orderedAt: minutesAgo(60),
      lines: [{ name: "Tee", pickStatus: "PICKED" }],
      packages: [{ items: [{ line: 0, quantity: 1 }], weightOz: 10 }],
    });
    const member = await createOrder(db, {
      ...claimed,
      number: "1240",
      lines: [{ name: "Mug", pickStatus: "PICKED" }],
    });
    await combined([lead.order, member.order]);

    await expect(
      completePacking(db, packer, { orderId: lead.order.id, expectedVersion: 1 }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.gateFailed" });

    const [box] = lead.packages;
    const [mug] = member.items;
    if (!box || !mug) throw new Error("fixture");
    await db.packageItem.create({ data: { packageId: box.id, orderItemId: mug.id, quantity: 1 } });
    await completePacking(db, packer, { orderId: member.order.id, expectedVersion: 1 });
    expect((await row(lead.order.id)).status).toBe("QA");
    expect((await row(member.order.id)).status).toBe("QA");
  });
});

describe("holds, resumes and overrides on a combined order", () => {
  it("holds the group with the reason on each member, and resumes it", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { lead, member } = await pendingPair();

    await hold(db, admin, { orderId: member.id, expectedVersion: 1, reason: "Address check" });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({
        status: "ON_HOLD",
        holdReason: "Address check",
        heldFromStatus: "PENDING",
      });
    }

    await resume(db, admin, { orderId: lead.id, expectedVersion: 2 });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "PENDING", holdReason: null });
    }
  });

  it("forces the whole group to a status", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { lead, member } = await pendingPair();

    await forceStatus(db, admin, {
      orderId: lead.id,
      expectedVersion: 1,
      to: "PACKING",
      reason: "Picked by hand",
    });
    expect((await row(member.id)).status).toBe("PACKING");
  });

  it("cancels a member by splitting it out first (#269)", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { lead, member } = await pendingPair();

    const cancelled = await cancel(db, admin, {
      orderId: member.id,
      expectedVersion: 1,
      reason: "Customer asked",
    });

    expect(cancelled).toMatchObject({ status: "CANCELLED", groupId: null });
    // A pair split in two dissolves; the lead carries on alone.
    expect(await row(lead.id)).toMatchObject({ status: "PENDING", groupId: null });
    expect(
      await db.auditEvent.count({ where: { orderId: member.id, action: "order.split" } }),
    ).toBe(1);
  });

  it("refuses to cancel a member for anyone who can't split it", async () => {
    const { member } = await pendingPair();
    for (const role of ["SCHEDULER", "SHIPPER"] as const) {
      const actor = await createActor(db, [role]);
      await expect(
        cancel(db, actor, { orderId: member.id, expectedVersion: 1, reason: "Customer asked" }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    expect(await row(member.id)).toMatchObject({ status: "PENDING", version: 1 });
  });
});

describe("claims on a combined order", () => {
  it("claims, releases and keeps alive every member", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { lead, member } = await pendingPair();

    await claim(db, picker, { orderId: member.id, expectedVersion: 1 });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ claimedById: picker.userId, version: 2 });
    }

    const later = new Date(Date.now() + 60_000);
    expect(await db.$transaction((tx) => touchClaim(tx, picker, lead.id, { now: later }))).toBe(
      true,
    );
    expect((await row(member.id)).claimedAt).toEqual(later);

    await release(db, picker, { orderId: lead.id }, { now: later });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ claimedById: null, version: 3 });
    }
  });

  it("takes over the group from someone else", async () => {
    const [ana, bo] = [await createActor(db, ["PICKER"]), await createActor(db, ["PICKER"])];
    const { lead, member } = await pendingPair();
    await claim(db, ana, { orderId: lead.id, expectedVersion: 1 });

    await expect(claim(db, bo, { orderId: member.id, expectedVersion: 2 })).rejects.toMatchObject({
      messageKey: "errors.workflow.claimedByOther",
    });
    await takeOver(db, bo, { orderId: member.id, expectedVersion: 2, confirm: true });
    for (const id of [lead.id, member.id]) {
      expect((await row(id)).claimedById).toBe(bo.userId);
    }
  });

  it("claims a group whole among several orders", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { lead, member } = await pendingPair();
    const alone = await order();

    const claimed = await claimMany(db, picker, {
      orders: [
        { id: lead.id, expectedVersion: 1 },
        { id: alone.id, expectedVersion: 1 },
      ],
    });

    expect(claimed.map((o) => o.id)).toEqual([lead.id, alone.id]);
    expect((await row(member.id)).claimedById).toBe(picker.userId);
  });
});

describe("queues with a combined order", () => {
  it("lists the group once, as its lead, with the group's counts, priority and date", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const zoneId = await standardZoneId(db);
    const { groupId, lead, member } = await pendingPair({
      lead: { priority: 0, lines: [{ quantity: 2 }] },
      member: { priority: 5, orderedAt: minutesAgo(10), lines: [{ quantity: 3 }, { quantity: 1 }] },
    });
    await order({ number: "1300", priority: 3, orderedAt: minutesAgo(5) });

    const page = await listQueue(db, picker, { zoneId, stage: "PENDING" });

    expect(page.rows.map((r) => r.number)).toEqual(["1234", "1300"]);
    expect(page.rows[0]).toMatchObject({
      id: lead.id,
      itemCount: 6,
      priority: 5,
      orderedAt: lead.orderedAt,
      combined: { groupId, leadOrderId: lead.id, numbers: ["1234", "1240"] },
    });
    expect(page.rows[1]?.combined).toBeNull();
    expect((await queueCounts(db, picker, { zoneId })).PENDING).toBe(2);

    // A member's number finds the group's row.
    const found = await listQueue(db, picker, { zoneId, stage: "PENDING", search: member.number });
    expect(found.rows.map((r) => r.id)).toEqual([lead.id]);
  });

  it("sums the members' open issues on the group's row", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const zoneId = await standardZoneId(db);
    const { member } = await pendingPair();
    await db.qualityIssue.create({
      data: {
        orderId: member.id,
        type: "DAMAGED_ITEM",
        severity: "MAJOR",
        description: "Dented",
        discoveredStage: "PICKING",
      },
    });

    const [first] = (await listQueue(db, picker, { zoneId, stage: "PENDING" })).rows;
    expect(first).toMatchObject({ openIssueCount: 1, topOpenSeverity: "MAJOR" });
  });

  it("pages past a group by its own sort keys", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const zoneId = await standardZoneId(db);
    await pendingPair({ member: { priority: 5 } });
    await order({ number: "1300", priority: 3 });
    await order({ number: "1301", priority: 1 });

    const first = await listQueue(db, picker, { zoneId, stage: "PENDING", limit: 1 });
    const rest = await listQueue(db, picker, {
      zoneId,
      stage: "PENDING",
      limit: 5,
      cursor: first.nextCursor ?? undefined,
    });
    expect([...first.rows, ...rest.rows].map((r) => r.number)).toEqual(["1234", "1300", "1301"]);
  });

  it("hands out the whole group as the next order", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const done = await order({
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: new Date(),
      priority: 9,
      lines: [{ pickStatus: "PICKED" }],
    });
    const { lead, member } = await pendingPair({ member: { priority: 5 } });
    await order({ number: "1300", priority: 3 });

    const result = await completePick(db, picker, {
      orderId: done.id,
      expectedVersion: 1,
      after: "next",
    });

    expect(result.nextOrderId).toBe(lead.id);
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "PICKING", claimedById: picker.userId });
    }
  });

  /** A Pending group whose lead's id sorts after its member's, as lock order sees them. */
  async function leadAfterMember() {
    const a = await order({ orderedAt: minutesAgo(60), priority: 5 });
    const b = await order({ orderedAt: minutesAgo(50), priority: 5 });
    const [low, high] = [a, b].toSorted((x, y) => (x.id < y.id ? -1 : 1)) as [Order, Order];
    await combined([high, low]);
    return { lead: high, member: low };
  }

  it("hands out a group whose lead's id sorts after its member's", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const done = await order({
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: new Date(),
      priority: 9,
      lines: [{ pickStatus: "PICKED" }],
    });
    const { lead, member } = await leadAfterMember();

    const result = await completePick(db, picker, {
      orderId: done.id,
      expectedVersion: 1,
      after: "next",
    });

    expect(result.nextOrderId).toBe(lead.id);
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "PICKING", claimedById: picker.userId });
    }
  });

  it("passes over a group whose member another transaction holds, without holding its lead", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const done = await order({
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: new Date(),
      priority: 9,
      lines: [{ pickStatus: "PICKED" }],
    });
    const { lead, member } = await leadAfterMember();
    const alone = await order({ number: "1300", priority: 1 });

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Another transaction mid-`lockUnit` on the group: it holds the member and would take the lead next.
    let leadTaken = false;
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${member.id}::uuid FOR UPDATE`;
        locked();
        await released;
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${lead.id}::uuid FOR UPDATE NOWAIT`;
        leadTaken = true;
      },
      { timeout: 20_000 },
    );
    await isLocked;

    const result = await Promise.race([
      completePick(db, picker, { orderId: done.id, expectedVersion: 1, after: "next" }),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 3_000)),
    ]);
    release();
    await holder;

    expect(result).toEqual({ nextOrderId: alone.id });
    expect(leadTaken).toBe(true);
  });
});
