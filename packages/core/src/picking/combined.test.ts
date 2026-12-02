import type { Db, Order } from "@woolrus/db";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { type BuiltOrder, createOrder, type LineSpec } from "../../test/factories";
import { completePick } from "./complete";
import { scan } from "./scan";
import { ORDER_CHANGED_CHANNEL } from "../workflow/notify";
import { getPickView, markOutOfStock, pickLine, substitute, unpickLine } from "./service";

// SPEC-combined-orders "Picking" (#266): a combined order is picked on one screen. The same product
// across members is one line; taps and scans fill the member lines lead first, then by order date.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const item = (id: string) => db.orderItem.findUniqueOrThrow({ where: { id } });

type Item = BuiltOrder["items"][number];
type Lines = LineSpec[] | ((leadLine: Item) => LineSpec[]);

/** Picking orders claimed by one picker, combined: #1234 (lead), #1240 and maybe #1251. */
async function combinedPick(lines: { lead: LineSpec[]; member: Lines; third?: Lines }) {
  const picker = await createActor(db, ["PICKER"]);
  const admin = await createActor(db, ["ADMIN"]);
  const claimed = {
    status: "PICKING" as const,
    version: 2,
    claimedById: picker.userId,
    claimedAt: new Date(),
  };
  const lead = await createOrder(db, {
    ...claimed,
    number: "1234",
    orderedAt: minutesAgo(90),
    lines: lines.lead,
  });
  const leadLine = lead.items[0] as Item;
  const linesOf = (l: Lines) => (typeof l === "function" ? l(leadLine) : l);
  // Created before the second member but ordered later: fill order is by order date.
  const third = lines.third
    ? await createOrder(db, {
        ...claimed,
        number: "1251",
        orderedAt: minutesAgo(10),
        lines: linesOf(lines.third),
      })
    : null;
  const member = await createOrder(db, {
    ...claimed,
    number: "1240",
    orderedAt: minutesAgo(30),
    lines: linesOf(lines.member),
  });
  const orders: Order[] = [lead.order, member.order, ...(third ? [third.order] : [])];
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.order.id, createdById: admin.userId as string },
  });
  await db.order.updateMany({
    where: { id: { in: orders.map((o) => o.id) } },
    data: { groupId: group.id },
  });
  return { picker, lead, member, third, groupId: group.id };
}

/** Two orders that both want 2 × Tee (one product, one barcode), and a Mug only on the member. */
async function teePair() {
  const tee = { name: "Tee", sku: "TEE-1", quantity: 2, barcode: "111" };
  const built = await combinedPick({
    lead: [tee],
    member: (leadTee) => [
      { quantity: 2, sameAs: leadTee },
      { name: "Mug", sku: "MUG-1" },
    ],
  });
  const [memberTee, mug] = built.member.items as [Item, Item];
  return { ...built, leadTee: built.lead.items[0] as Item, memberTee, mug };
}

describe("the pick view of a combined order", () => {
  it("lists every member's lines, one line per product with order chips in fill order", async () => {
    const { picker, lead, member, leadTee, memberTee, mug } = await teePair();

    for (const orderId of [lead.order.id, member.order.id]) {
      const view = await getPickView(db, picker, { orderId });
      expect(view.total).toBe(2);
      expect(view.done).toBe(0);
      const tee = view.lines.find((l) => l.name === "Tee");
      expect(tee).toMatchObject({
        id: leadTee.id,
        quantity: 4,
        pickedQuantity: 0,
        pickStatus: "PENDING",
        parts: [
          { itemId: leadTee.id, orderId: lead.order.id, number: "1234", quantity: 2 },
          { itemId: memberTee.id, orderId: member.order.id, number: "1240", quantity: 2 },
        ],
      });
      expect(view.lines.find((l) => l.name === "Mug")).toMatchObject({
        id: mug.id,
        quantity: 1,
        parts: [{ itemId: mug.id, number: "1240", quantity: 1 }],
      });
    }
  });

  it("keeps the same variation with different line meta (a monogram) as separate lines", async () => {
    const monogram = (option: string) => [{ name: "Monogram", option }];
    const { picker, lead, member } = await combinedPick({
      lead: [{ name: "Tee", sku: "TEE-1", attributes: monogram("AB") }],
      member: (leadTee) => [
        { sameAs: leadTee, attributes: monogram("CD") },
        { sameAs: leadTee, attributes: monogram("AB") },
      ],
    });
    const [cd, ab] = member.items as [Item, Item];

    const view = await getPickView(db, picker, { orderId: lead.order.id });

    expect(view.total).toBe(2);
    const parts = view.lines.map((l) => l.parts?.map((p) => p.itemId));
    expect(parts).toEqual(
      expect.arrayContaining([[(lead.items[0] as Item).id, ab.id], [cd.id]]),
    );
  });

  it("leaves an order alone without parts", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { order } = await createOrder(db, {
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: new Date(),
    });
    const view = await getPickView(db, picker, { orderId: order.id });
    expect(view.lines[0]?.parts).toBeUndefined();
  });
});

describe("tapping an aggregated line", () => {
  it("fills the lead's line first, then the next member's", async () => {
    const { picker, leadTee, memberTee } = await teePair();

    const one = await pickLine(db, picker, { itemId: leadTee.id, quantity: 1 });
    expect(one.line).toMatchObject({ id: leadTee.id, quantity: 4, pickedQuantity: 1 });
    expect(await item(leadTee.id)).toMatchObject({ pickedQuantity: 1, pickStatus: "PENDING" });
    expect(await item(memberTee.id)).toMatchObject({ pickedQuantity: 0 });

    const three = await pickLine(db, picker, { itemId: leadTee.id, quantity: 3 });
    expect(three.line.parts).toMatchObject([
      { pickedQuantity: 2, pickStatus: "PICKED" },
      { pickedQuantity: 1, pickStatus: "PENDING" },
    ]);
    expect(three).toMatchObject({ done: 0, total: 2 });
  });

  it("a line only one member has notifies every member of the group", async () => {
    const { picker, lead, member, mug } = await teePair();
    const listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    const notified: string[] = [];
    listener.on("notification", (msg) => notified.push(JSON.parse(msg.payload ?? "null").id));
    await listener.query(`LISTEN ${ORDER_CHANGED_CHANNEL}`);
    try {
      await pickLine(db, picker, { itemId: mug.id });
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      await listener.end();
    }

    expect(notified.toSorted()).toEqual([lead.order.id, member.order.id].toSorted());
  });

  it("un-picks in reverse: the last member's units go first", async () => {
    const { picker, leadTee, memberTee } = await teePair();
    await pickLine(db, picker, { itemId: leadTee.id });
    expect(await item(memberTee.id)).toMatchObject({ pickedQuantity: 2, pickStatus: "PICKED" });

    const result = await pickLine(db, picker, { itemId: leadTee.id, quantity: 1 });

    expect(await item(memberTee.id)).toMatchObject({ pickedQuantity: 0, pickStatus: "PENDING" });
    expect(await item(leadTee.id)).toMatchObject({ pickedQuantity: 1, pickStatus: "PENDING" });
    expect(result.line).toMatchObject({ pickedQuantity: 1, pickStatus: "PENDING" });
  });

  it("picks the whole line on every member, and unpick puts every member back", async () => {
    const { picker, lead, member, leadTee, memberTee } = await teePair();

    const picked = await pickLine(db, picker, { itemId: memberTee.id });
    expect(picked.line).toMatchObject({ id: leadTee.id, pickedQuantity: 4, pickStatus: "PICKED" });
    expect(picked).toMatchObject({ done: 1, total: 2 });
    // One audit row per member line, on that member's order.
    for (const [orderId, itemId] of [
      [lead.order.id, leadTee.id],
      [member.order.id, memberTee.id],
    ] as const) {
      expect(
        await db.auditEvent.findMany({ where: { entityId: itemId, action: "pick.pickLine" } }),
      ).toMatchObject([{ orderId }]);
    }

    const back = await unpickLine(db, picker, { itemId: leadTee.id });
    expect(back.line).toMatchObject({ pickedQuantity: 0, pickStatus: "PENDING" });
    for (const id of [leadTee.id, memberTee.id]) {
      expect(await item(id)).toMatchObject({ pickedQuantity: 0, pickStatus: "PENDING" });
    }
  });

  it("refuses more than the line's total", async () => {
    const { picker, leadTee } = await teePair();
    await expect(pickLine(db, picker, { itemId: leadTee.id, quantity: 5 })).rejects.toMatchObject({
      messageKey: "errors.validation",
    });
  });

  it("fills members by order date after the lead", async () => {
    const tee = { name: "Tee", sku: "TEE-1", quantity: 1 };
    const same = (leadTee: Item) => [{ quantity: 1, sameAs: leadTee }];
    const built = await combinedPick({ lead: [tee], member: same, third: same });
    const [third] = (built.third as BuiltOrder).items as [Item];

    const result = await pickLine(db, built.picker, { itemId: third.id, quantity: 2 });

    expect(result.line.parts?.map((p) => [p.number, p.pickedQuantity])).toEqual([
      ["1234", 1],
      ["1240", 1],
      ["1251", 0],
    ]);
  });
});

describe("scanning on a combined order", () => {
  it("counts each scan on the lead's line until it's full, then on the member's", async () => {
    const { picker, lead, leadTee, memberTee } = await teePair();
    const scanOnce = () =>
      scan(db, picker, { orderId: lead.order.id, code: "111", scanId: crypto.randomUUID() });

    await scanOnce();
    await scanOnce();
    expect(await item(leadTee.id)).toMatchObject({ pickedQuantity: 2, pickStatus: "PICKED" });
    expect(await item(memberTee.id)).toMatchObject({ pickedQuantity: 0 });

    const third = await scanOnce();
    expect(await item(memberTee.id)).toMatchObject({ pickedQuantity: 1 });
    expect(third.line).toMatchObject({ id: leadTee.id, pickedQuantity: 3, quantity: 4 });
  });
});

describe("exceptions on an aggregated line", () => {
  it("Out of Stock writes the chosen member line, and the card shows it", async () => {
    const { picker, leadTee, memberTee } = await teePair();
    await pickLine(db, picker, { itemId: leadTee.id, quantity: 2 });

    const result = await markOutOfStock(db, picker, {
      itemId: memberTee.id,
      foundQuantity: 1,
      note: "Only one on the shelf",
      idempotencyKey: crypto.randomUUID(),
    });

    expect(await item(leadTee.id)).toMatchObject({ pickStatus: "PICKED", pickedQuantity: 2 });
    expect(await item(memberTee.id)).toMatchObject({
      pickStatus: "OUT_OF_STOCK",
      pickedQuantity: 1,
    });
    expect(result.line).toMatchObject({
      id: leadTee.id,
      pickStatus: "OUT_OF_STOCK",
      pickedQuantity: 3,
      parts: [{ pickStatus: "PICKED" }, { pickStatus: "OUT_OF_STOCK", pickedQuantity: 1 }],
    });
  });

  it("a substituted member line counts as done in the aggregate", async () => {
    const { picker, leadTee, memberTee } = await teePair();
    await pickLine(db, picker, { itemId: leadTee.id, quantity: 2 });

    const result = await substitute(db, picker, {
      itemId: memberTee.id,
      substitute: "Tee (navy)",
      idempotencyKey: crypto.randomUUID(),
    });

    expect(result.line).toMatchObject({
      pickStatus: "SUBSTITUTED",
      pickedQuantity: 4,
      substitutionNote: "Tee (navy)",
    });
    expect(result).toMatchObject({ done: 1, total: 2 });
  });
});

describe("completing the pick of a combined order", () => {
  it("moves the whole group once every member's lines are picked", async () => {
    const { picker, lead, member, leadTee, mug } = await teePair();
    await pickLine(db, picker, { itemId: leadTee.id });

    await expect(
      completePick(db, picker, { orderId: lead.order.id, expectedVersion: 2, after: "queue" }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.gateFailed" });

    await pickLine(db, picker, { itemId: mug.id });
    await completePick(db, picker, { orderId: lead.order.id, expectedVersion: 2, after: "queue" });

    for (const id of [lead.order.id, member.order.id]) {
      expect(await db.order.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: "PACKING",
      });
      expect(await db.orderStageEvent.count({ where: { orderId: id } })).toBe(1);
    }
  });
});
