import type { Db, Order } from "@woolrus/db";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { type BuiltOrder, createOrder, type LineSpec } from "../../test/factories";
import { completePack } from "../packing/complete";
import { getPackView } from "../packing/queries";
import {
  addPackage,
  packRemaining,
  packUnits,
  scanIntoPackage,
  unpackUnits,
} from "../packing/service";
import { ORDER_CHANGED_CHANNEL } from "../workflow/notify";

// SPEC-combined-orders "Packing" (#267): a combined order packs into shared boxes the lead owns.
// Any member's items go into them; items of an order outside the group don't.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const key = () => crypto.randomUUID();
const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

/** Puts the orders in one live combined order, the first as lead, as `combineOrders` leaves them. */
async function combine(orders: Order[]) {
  const admin = await createActor(db, ["ADMIN"]);
  const [lead] = orders;
  if (!lead || !admin.userId) throw new Error("combine: no orders");
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.userId },
  });
  await db.order.updateMany({
    where: { id: { in: orders.map((o) => o.id) } },
    data: { groupId: group.id },
  });
}

/**
 * #1234 (lead: 2 Tee, 1 Mug) and #1240 (1 Tee, 1 Cap), combined in Packing under one packer's
 * claim, with an empty box on the lead.
 */
async function packingPair() {
  const packer = await createActor(db, ["PACKER"]);
  const claimed = {
    status: "PACKING" as const,
    claimedById: packer.userId,
    claimedAt: new Date(),
  };
  const picked = (l: LineSpec): LineSpec => ({ pickStatus: "PICKED", ...l });
  const lead = await createOrder(db, {
    ...claimed,
    number: "1234",
    orderedAt: minutesAgo(60),
    lines: [picked({ name: "Tee", sku: "TEE", quantity: 2 }), picked({ name: "Mug", sku: "MUG" })],
  });
  const [tee, mug] = lead.items;
  if (!tee || !mug) throw new Error("fixture");
  const member = await createOrder(db, {
    ...claimed,
    number: "1240",
    orderedAt: minutesAgo(10),
    lines: [picked({ sameAs: tee }), picked({ name: "Cap", sku: "CAP" })],
  });
  await combine([lead.order, member.order]);
  const box = await db.box.create({
    data: { name: "Medium", lengthIn: 12, widthIn: 10, heightIn: 8, maxWeightOz: 400 },
  });
  const added = await addPackage(db, packer, {
    orderId: lead.order.id,
    box: { boxId: box.id },
    idempotencyKey: key(),
  });
  const pkg = added.packages[0]?.id as string;
  return { packer, lead, member, pkg, box };
}

const item = (built: BuiltOrder, i: number) => built.items[i]?.id as string;

describe("the pack view of a combined order", () => {
  it("lists every member's lines, the same product as one line with order chips", async () => {
    const { packer, lead, member } = await packingPair();

    for (const orderId of [lead.order.id, member.order.id]) {
      const view = await getPackView(db, packer, { orderId });
      expect(view.lines.map((l) => [l.name, l.quantity, l.unassigned])).toEqual(
        expect.arrayContaining([
          ["Tee", 3, 3],
          ["Mug", 1, 1],
          ["Cap", 1, 1],
        ]),
      );
      expect(view.lines).toHaveLength(3);
      const tee = view.lines.find((l) => l.name === "Tee");
      expect(tee?.id).toBe(item(lead, 0));
      expect(tee?.orders).toEqual([
        { orderItemId: item(lead, 0), orderNumber: "1234", quantity: 2, unassigned: 2 },
        { orderItemId: item(member, 0), orderNumber: "1240", quantity: 1, unassigned: 1 },
      ]);
      expect(view.lines.find((l) => l.name === "Cap")?.orders).toEqual([
        { orderItemId: item(member, 1), orderNumber: "1240", quantity: 1, unassigned: 1 },
      ]);
      expect(view.packages).toHaveLength(1);
    }
  });

  it("keeps the same variation with different line meta (a monogram) as separate cards", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const claimed = {
      status: "PACKING" as const,
      claimedById: packer.userId,
      claimedAt: new Date(),
    };
    const monogram = (option: string) => [{ name: "Monogram", option }];
    const lead = await createOrder(db, {
      ...claimed,
      orderedAt: minutesAgo(60),
      lines: [{ name: "Tee", pickStatus: "PICKED", attributes: monogram("AB") }],
    });
    const tee = lead.items[0];
    if (!tee) throw new Error("fixture");
    const member = await createOrder(db, {
      ...claimed,
      orderedAt: minutesAgo(10),
      lines: [{ sameAs: tee, pickStatus: "PICKED", attributes: monogram("CD") }],
    });
    await combine([lead.order, member.order]);
    const { packages } = await addPackage(db, packer, {
      orderId: lead.order.id,
      box: { lengthIn: 12, widthIn: 10, heightIn: 8 },
      idempotencyKey: key(),
    });

    const view = await getPackView(db, packer, { orderId: lead.order.id });
    expect(view.lines.map((l) => l.orders.map((o) => o.orderItemId))).toEqual(
      expect.arrayContaining([[item(lead, 0)], [item(member, 0)]]),
    );
    expect(view.lines).toHaveLength(2);
    await expect(
      packUnits(db, packer, {
        packageId: packages[0]?.id as string,
        orderItemId: item(lead, 0),
        quantity: 2,
      }),
    ).rejects.toMatchObject({ messageKey: "errors.packing.nothingToPack" });
  });

  it("shows no chips on an order alone", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const { order } = await createOrder(db, {
      status: "PACKING",
      claimedById: packer.userId,
      claimedAt: new Date(),
      lines: [{ pickStatus: "PICKED" }],
    });
    const view = await getPackView(db, packer, { orderId: order.id });
    expect(view.lines[0]?.orders).toEqual([]);
  });
});

describe("packing a combined order", () => {
  it("packs a member's units into the lead's box, each packed line with its order chip", async () => {
    const { packer, member, pkg } = await packingPair();

    const result = await packUnits(db, packer, { packageId: pkg, orderItemId: item(member, 1) });

    expect(result.packages[0]?.items).toEqual([
      expect.objectContaining({ orderItemId: item(member, 1), quantity: 1, orderNumber: "1240" }),
    ]);
    expect(result.lines.find((l) => l.name === "Cap")).toMatchObject({
      unassigned: 0,
      packedIn: [{ packageId: pkg, number: 1, quantity: 1 }],
    });
  });

  it("notifies every member of the group, not just the lead", async () => {
    const { packer, lead, member, pkg } = await packingPair();
    const listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    const notified: string[] = [];
    listener.on("notification", (msg) => notified.push(JSON.parse(msg.payload ?? "null").id));
    await listener.query(`LISTEN ${ORDER_CHANGED_CHANNEL}`);
    try {
      await packUnits(db, packer, { packageId: pkg, orderItemId: item(member, 1) });
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      await listener.end();
    }

    expect(notified.toSorted()).toEqual([lead.order.id, member.order.id].toSorted());
  });

  it("refuses units of an order outside the group", async () => {
    const { packer, pkg } = await packingPair();
    const outsider = await createOrder(db, {
      status: "PACKING",
      lines: [{ pickStatus: "PICKED" }],
    });

    await expect(
      packUnits(db, packer, { packageId: pkg, orderItemId: item(outsider, 0) }),
    ).rejects.toMatchObject({ messageKey: "errors.packing.lineNotPackable" });
  });

  it("fills an aggregated line lead first, then the next member", async () => {
    const { packer, lead, member, pkg } = await packingPair();

    const result = await packUnits(db, packer, {
      packageId: pkg,
      orderItemId: item(lead, 0),
      quantity: 3,
    });

    const held = new Map(result.packages[0]?.items.map((it) => [it.orderItemId, it.quantity]));
    expect(held.get(item(lead, 0))).toBe(2);
    expect(held.get(item(member, 0))).toBe(1);
    await expect(
      packUnits(db, packer, { packageId: pkg, orderItemId: item(lead, 0) }),
    ).rejects.toMatchObject({ messageKey: "errors.packing.nothingToPack" });
  });

  it("scans fill the lead's line first, then the member's", async () => {
    const { packer, lead, member, pkg } = await packingPair();
    const scan = () => scanIntoPackage(db, packer, { packageId: pkg, code: "TEE", scanId: key() });

    await scan();
    await scan();
    const third = await scan();
    const tee = third.lines.find((l) => l.name === "Tee");
    expect(tee?.orders.map((o) => [o.orderItemId, o.unassigned])).toEqual([
      [item(lead, 0), 0],
      [item(member, 0), 0],
    ]);
    const rows = await db.packageItem.findMany({ where: { packageId: pkg } });
    expect(Object.fromEntries(rows.map((r) => [r.orderItemId, r.quantity]))).toEqual({
      [item(lead, 0)]: 2,
      [item(member, 0)]: 1,
    });
    await expect(scan()).rejects.toMatchObject({ messageKey: "errors.packing.scanAlreadyPacked" });
  });

  it("refuses a scan of a product on an order outside the group as not on the order", async () => {
    const { packer, pkg } = await packingPair();
    await createOrder(db, { lines: [{ name: "Mint balm", sku: "MINT" }] });

    await expect(
      scanIntoPackage(db, packer, { packageId: pkg, code: "MINT", scanId: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.picking.scanNotOnOrder" });
  });

  it("packs the remaining units of every member and unpacks a member's line", async () => {
    const { packer, member, pkg } = await packingPair();

    const all = await packRemaining(db, packer, { packageId: pkg });
    expect(all.lines.every((l) => l.unassigned === 0)).toBe(true);
    expect(all.packages[0]?.units).toBe(5);

    const out = await unpackUnits(db, packer, { packageId: pkg, orderItemId: item(member, 1) });
    expect(out.lines.find((l) => l.name === "Cap")?.unassigned).toBe(1);
  });

  it("adds a package for a member on the lead", async () => {
    const { packer, lead, member, box } = await packingPair();

    const result = await addPackage(db, packer, {
      orderId: member.order.id,
      box: { boxId: box.id },
      idempotencyKey: key(),
    });

    expect(result.packages.map((p) => p.number)).toEqual([1, 2]);
    expect(await db.package.count({ where: { orderId: lead.order.id } })).toBe(2);
    expect(await db.package.count({ where: { orderId: member.order.id } })).toBe(0);
  });
});

describe("completing a combined order", () => {
  it("passes the packed gate only with every member packed, then moves the group", async () => {
    const { packer, lead, member, pkg } = await packingPair();
    await packUnits(db, packer, { packageId: pkg, orderItemId: item(lead, 0), quantity: 3 });
    await packUnits(db, packer, { packageId: pkg, orderItemId: item(lead, 1) });
    await db.package.update({ where: { id: pkg }, data: { weightOz: 30 } });

    const before = await getPackView(db, packer, { orderId: lead.order.id });
    expect(before.unmet).not.toEqual([]);
    await expect(
      completePack(db, packer, { orderId: lead.order.id, expectedVersion: 1, after: "queue" }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.gateFailed" });

    await packUnits(db, packer, { packageId: pkg, orderItemId: item(member, 1) });
    await db.package.update({ where: { id: pkg }, data: { weightOz: 30, weightStale: false } });
    expect((await getPackView(db, packer, { orderId: lead.order.id })).unmet).toEqual([]);
    const generation = (await row(lead.order.id)).rateGeneration;

    await completePack(db, packer, { orderId: lead.order.id, expectedVersion: 1, after: "queue" });

    expect((await row(lead.order.id)).status).toBe("QA");
    expect((await row(member.order.id)).status).toBe("QA");
    expect((await row(lead.order.id)).rateGeneration).toBeGreaterThan(generation);
  });
});
