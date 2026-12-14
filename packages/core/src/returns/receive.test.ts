import type { ReceiveLineInput, ReturnStatus, UnannouncedLineInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import type { Actor } from "../permissions";
import { getReturn, orderReturns } from "./queries";
import { findReturnable, receiveReturn, receiveUnannounced, UNANNOUNCED_REASON } from "./receive";
import { startReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const key = () => {
  keys += 1;
  return `receive-key-${keys}`;
};

/**
 * A Completed order 10234 with 3 candles and 1 diffuser, and a return R10234-1 for 3 candles and
 * the diffuser, opened by an admin.
 */
async function setup(spec: OrderSpec = {}) {
  const admin = await createActor(db, ["ADMIN"]);
  const packer = await createActor(db, ["PACKER"]);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    customerName: "Ada Lovelace",
    lines: [
      { quantity: 3, name: "Candle" },
      { quantity: 1, name: "Diffuser" },
    ],
    ...spec,
  });
  const [candle, diffuser] = built.items.map((item) => item.id) as [string, string];
  const view = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [
      { orderItemId: candle, quantity: 3 },
      { orderItemId: diffuser, quantity: 1 },
    ],
    reason: "Changed their mind",
    idempotencyKey: key(),
  });
  return { admin, packer, ...built, candle, diffuser, returnId: view.id };
}

const receive = (
  actor: Actor,
  returnId: string,
  lines: ReceiveLineInput[],
  done = false,
  idempotencyKey = key(),
) => receiveReturn(db, actor, { returnId, lines, done, idempotencyKey });

const setStatus = (returnId: string, status: ReturnStatus) =>
  db.returnRequest.update({ where: { id: returnId }, data: { status } });

describe("findReturnable", () => {
  it.each(["R10234-1", "r10234-1", "10234-1", " 10234-1 "])("finds the return by %j", async (q) => {
    const { packer, returnId } = await setup();
    expect(await findReturnable(db, packer, { q })).toEqual({
      return: {
        id: returnId,
        rmaNumber: "R10234-1",
        status: "APPROVED",
        orderNumber: "10234",
        customerName: "Ada Lovelace",
      },
      orders: [],
    });
  });

  it("finds nothing for an unknown number", async () => {
    const { packer } = await setup();
    expect(await findReturnable(db, packer, { q: "R10234-9" })).toEqual({
      return: null,
      orders: [],
    });
  });

  it.each(["PICKER", "QA", "SHIPPER"] as const)("is forbidden to %s", async (role) => {
    await setup();
    const actor = await createActor(db, [role]);
    await expect(findReturnable(db, actor, { q: "R10234-1" })).rejects.toMatchObject({
      messageKey: "errors.forbidden",
    });
  });
});

describe("findReturnable: order lookup", () => {
  /** Completed 20001 (Grace Hopper, shipped with 1Z999), a Completed 20002 and a Ready 20003. */
  async function orders() {
    const packer = await createActor(db, ["PACKER"]);
    const grace = await createOrder(db, {
      status: "COMPLETED",
      number: "20001",
      customerName: "Grace Hopper",
      lines: [{ quantity: 1, name: "Candle", pickStatus: "PICKED" }],
      packages: [{ items: [{ line: 0, quantity: 1 }], label: "ACTIVE" }],
    });
    await db.order.update({
      where: { id: grace.order.id },
      data: { customerEmail: "grace@navy.test" },
    });
    await db.shippingLabel.updateMany({
      where: { orderId: grace.order.id },
      data: { trackingNumber: "1Z999AA10123456784" },
    });
    const other = await createOrder(db, {
      status: "COMPLETED",
      number: "20002",
      customerName: "Alan Turing",
    });
    await createOrder(db, { status: "READY", number: "20003", customerName: "Grace Kelly" });
    return { packer, grace: grace.order.id, other: other.order.id };
  }

  const ids = async (actor: Actor, q: string) =>
    (await findReturnable(db, actor, { q })).orders.map((order) => order.id);

  it.each([
    ["order number", "20001"],
    ["order number with #", "#20001"],
    ["part of the customer's name, any case", "grace hop"],
    ["email", "GRACE@navy.test"],
    ["a label's tracking number", "1z999aa10123456784"],
  ])("matches a Completed order by %s", async (_, q) => {
    const { packer, grace } = await orders();
    expect(await ids(packer, q)).toEqual([grace]);
  });

  it("matches a package's tracking number on the label", async () => {
    const { packer, grace } = await orders();
    await db.shippingLabel.updateMany({
      where: { orderId: grace },
      data: { trackingNumber: null },
    });
    await db.shippingLabelPackage.updateMany({
      where: { label: { orderId: grace } },
      data: { trackingNumber: "9400111899223197428490" },
    });
    expect(await ids(packer, "9400 1118 9922 3197 4284 90")).toEqual([grace]);
  });

  it("shows the order's number, customer, email and completion", async () => {
    const { packer, grace } = await orders();
    const { return: found, orders: matches } = await findReturnable(db, packer, { q: "20001" });
    expect(found).toBeNull();
    expect(matches).toEqual([
      {
        id: grace,
        number: "20001",
        customerName: "Grace Hopper",
        customerEmail: "grace@navy.test",
        completedAt: expect.any(Date),
      },
    ]);
  });

  it("leaves out orders that aren't Completed", async () => {
    const { packer } = await orders();
    expect(await ids(packer, "20003")).toEqual([]);
    expect(await ids(packer, "Kelly")).toEqual([]);
  });

  it("gives at most 10, the most recently completed first", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const made: string[] = [];
    for (let n = 0; n < 12; n += 1) {
      const { order } = await createOrder(db, {
        status: "COMPLETED",
        number: `3000${n}`,
        customerName: "Same Name",
      });
      await db.order.update({
        where: { id: order.id },
        data: { completedAt: new Date(Date.UTC(2026, 0, 1 + n)) },
      });
      made.push(order.id);
    }
    expect(await ids(packer, "same name")).toEqual(made.reverse().slice(0, 10));
  });

  it("finds the return, not orders, when the query is an RMA number", async () => {
    const { packer, returnId } = await setup();
    const result = await findReturnable(db, packer, { q: "R10234-1" });
    expect(result.return?.id).toBe(returnId);
    expect(result.orders).toEqual([]);
  });
});

describe("receiveReturn", () => {
  it("Save logs the parcel: RECEIVED, received at and by, conditions kept, restock from the condition", async () => {
    const { packer, candle, diffuser, returnId } = await setup();

    const view = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ]);

    expect(view.status).toBe("RECEIVED");
    expect(view.receivedAt).toBeInstanceOf(Date);
    expect(view.receivedBy).not.toBeNull();
    expect(view.lines).toMatchObject([
      { orderItemId: candle, quantity: 3, condition: "UNOPENED", restock: true },
      { orderItemId: diffuser, quantity: 1, condition: null, restock: false },
    ]);
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: returnId } });
    expect(row.receivedById).toBe(packer.userId);
    const items = await db.returnItem.findMany({ where: { returnId }, orderBy: { id: "asc" } });
    expect(items.map((item) => item.inspectedById)).toEqual([packer.userId, null]);
  });

  it("sets received at and by only the first time", async () => {
    const { packer, admin, candle, diffuser, returnId } = await setup();
    const lines = [
      { orderItemId: candle, quantity: 3, condition: null },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ];
    const first = await receive(packer, returnId, lines);
    const second = await receive(admin, returnId, lines);
    expect(second.receivedAt).toEqual(first.receivedAt);
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: returnId } });
    expect(row.receivedById).toBe(packer.userId);
  });

  it("defaults restock: Unopened yes; Opened, Damaged and Not received no", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    const view = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 1, condition: "UNOPENED" },
      { orderItemId: candle, quantity: 1, condition: "OPENED" },
      { orderItemId: candle, quantity: 1, condition: "DAMAGED" },
      { orderItemId: diffuser, quantity: 1, condition: "NOT_RECEIVED" },
    ]);
    expect(view.lines.map((line) => [line.condition, line.restock])).toEqual([
      ["UNOPENED", true],
      ["OPENED", false],
      ["DAMAGED", false],
      ["NOT_RECEIVED", false],
    ]);
  });

  it("lets the receiver change restock, except for Not received", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    const view = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 2, condition: "UNOPENED", restock: false },
      { orderItemId: candle, quantity: 1, condition: "OPENED", restock: true },
      { orderItemId: diffuser, quantity: 1, condition: "DAMAGED" },
    ]);
    expect(view.lines.map((line) => line.restock)).toEqual([false, true, false]);

    await expect(
      receive(packer, returnId, [
        { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
        { orderItemId: diffuser, quantity: 1, condition: "NOT_RECEIVED", restock: true },
      ]),
    ).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      messageKey: "errors.returns.notReceivedRestock",
    });
  });

  it("splits a line when its units differ, keeping the line's total", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    const split = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 2, condition: "UNOPENED" },
      { orderItemId: candle, quantity: 1, condition: "DAMAGED" },
      { orderItemId: diffuser, quantity: 1, condition: "OPENED" },
    ]);
    expect(split.lines.map((line) => [line.name, line.quantity, line.condition])).toEqual([
      ["Candle", 2, "UNOPENED"],
      ["Candle", 1, "DAMAGED"],
      ["Diffuser", 1, "OPENED"],
    ]);

    // Joined again on the next save.
    const joined = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
      { orderItemId: diffuser, quantity: 1, condition: "OPENED" },
    ]);
    expect(joined.lines.map((line) => [line.name, line.quantity])).toEqual([
      ["Candle", 3],
      ["Diffuser", 1],
    ]);
  });

  it.each([
    [
      "more units",
      (c: string, d: string) => [
        { orderItemId: c, quantity: 3, condition: null },
        { orderItemId: c, quantity: 1, condition: null },
        { orderItemId: d, quantity: 1, condition: null },
      ],
    ],
    [
      "fewer units",
      (c: string, d: string) => [
        { orderItemId: c, quantity: 2, condition: null },
        { orderItemId: d, quantity: 1, condition: null },
      ],
    ],
    ["a missing line", (c: string) => [{ orderItemId: c, quantity: 3, condition: null }]],
  ])("refuses rows that don't add up to the return's lines (%s)", async (_, rows) => {
    const { packer, candle, diffuser, returnId } = await setup();
    await expect(
      receive(packer, returnId, rows(candle, diffuser) as ReceiveLineInput[]),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST", messageKey: "errors.returns.receivedLines" });
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: returnId } });
    expect(row.status).toBe("APPROVED");
  });

  it("Done needs every condition and gives INSPECTED", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    await expect(
      receive(
        packer,
        returnId,
        [
          { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
          { orderItemId: diffuser, quantity: 1, condition: null },
        ],
        true,
      ),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST", messageKey: "errors.returns.conditionMissing" });

    const view = await receive(
      packer,
      returnId,
      [
        { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
        { orderItemId: diffuser, quantity: 1, condition: "DAMAGED" },
      ],
      true,
    );
    expect(view.status).toBe("INSPECTED");
    expect(view.receivedAt).toBeInstanceOf(Date);
  });

  it.each(["APPROVED", "LABEL_SENT", "RECEIVED"] as const)("receives from %s", async (status) => {
    const { packer, candle, diffuser, returnId } = await setup();
    await setStatus(returnId, status);
    const view = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 3, condition: null },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ]);
    expect(view.status).toBe("RECEIVED");
  });

  it.each(["INSPECTED", "UNANNOUNCED", "CLOSED", "REJECTED"] as const)(
    "refuses a return that is %s",
    async (status) => {
      const { packer, candle, diffuser, returnId } = await setup();
      await setStatus(returnId, status);
      await expect(
        receive(packer, returnId, [
          { orderItemId: candle, quantity: 3, condition: "UNOPENED" },
          { orderItemId: diffuser, quantity: 1, condition: "UNOPENED" },
        ]),
      ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.returns.notReceivable" });
    },
  );

  it("records a lot, and clears it when blank", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    const withLot = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED", lotCode: " BASE1234.A12A0124 " },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ]);
    expect(withLot.lines[0]?.lotCode).toBe("BASE1234.A12A0124");
    const cleared = await receive(packer, returnId, [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED", lotCode: "" },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ]);
    expect(cleared.lines[0]?.lotCode).toBeNull();
  });

  it("audits Save as return.receive and Done as return.inspect", async () => {
    const { packer, order, candle, diffuser, returnId } = await setup();
    const lines = [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED" as const },
      { orderItemId: diffuser, quantity: 1, condition: "OPENED" as const },
    ];
    await receive(packer, returnId, lines);
    await receive(packer, returnId, lines, true);
    const rows = await db.auditEvent.findMany({
      where: { entityId: returnId, action: { in: ["return.receive", "return.inspect"] } },
      orderBy: { at: "asc" },
    });
    expect(rows.map((row) => [row.action, row.orderId])).toEqual([
      ["return.receive", order.id],
      ["return.inspect", order.id],
    ]);
    expect(rows[1]?.after).toMatchObject({ rmaNumber: "R10234-1", status: "INSPECTED" });
  });

  it("replays a repeated request instead of receiving twice", async () => {
    const { packer, candle, diffuser, returnId } = await setup();
    const lines = [
      { orderItemId: candle, quantity: 3, condition: "UNOPENED" as const },
      { orderItemId: diffuser, quantity: 1, condition: "OPENED" as const },
    ];
    const first = await receive(packer, returnId, lines, true, "same-key");
    const again = await receive(packer, returnId, lines, true, "same-key");
    expect(again).toEqual(first);
  });

  it("allows Admins and Packers", async () => {
    const { admin, candle, diffuser, returnId } = await setup();
    const view = await receive(admin, returnId, [
      { orderItemId: candle, quantity: 3, condition: null },
      { orderItemId: diffuser, quantity: 1, condition: null },
    ]);
    expect(view.status).toBe("RECEIVED");
  });

  it.each(["PICKER", "QA", "SHIPPER"] as const)("is forbidden to %s", async (role) => {
    const { candle, diffuser, returnId } = await setup();
    const actor = await createActor(db, [role]);
    await expect(
      receive(actor, returnId, [
        { orderItemId: candle, quantity: 3, condition: null },
        { orderItemId: diffuser, quantity: 1, condition: null },
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
  });
});

describe("lots on a return's lines", () => {
  /** Makes the candle's product need a lot, and packs the order's candles with `lots`. */
  async function lotTracked(lots: string[]) {
    const built = await setup({
      lines: [
        { quantity: 3, name: "Candle", pickStatus: "PICKED" },
        { quantity: 1, name: "Diffuser", pickStatus: "PICKED" },
      ],
      packages: [
        {
          items: [
            { line: 0, quantity: 3 },
            { line: 1, quantity: 1 },
          ],
        },
      ],
    });
    const candleItem = await db.orderItem.findUniqueOrThrow({ where: { id: built.candle } });
    await db.product.update({
      where: { id: candleItem.productId as string },
      data: { lumexiaItemId: "item-1", lotOverride: true },
    });
    const boxLine = await db.packageItem.findFirstOrThrow({
      where: { orderItemId: built.candle },
    });
    for (const [position, lotNumber] of lots.entries()) {
      await db.packageItemLot.create({
        data: { packageItemId: boxLine.id, lotNumber, quantity: 1, position },
      });
    }
    return built;
  }

  it("marks a lot-tracked line and prefills the order's single packed lot", async () => {
    const { packer, returnId } = await lotTracked(["BASE1234.A12A0124"]);
    const loaded = await getReturn(db, packer, { returnId });
    expect(loaded.lines.map((line) => [line.name, line.lotTracked, line.packedLotCode])).toEqual([
      ["Candle", true, "BASE1234.A12A0124"],
      ["Diffuser", false, null],
    ]);
  });

  it("gives the order's lines the same lot fields, for receiving unannounced", async () => {
    const { packer, order } = await lotTracked(["BASE1234.A12A0124"]);
    const { lines, orderNumber, customerName } = await orderReturns(db, packer, {
      orderId: order.id,
    });
    expect([orderNumber, customerName]).toEqual(["10234", "Ada Lovelace"]);
    expect(lines.map((line) => [line.name, line.lotTracked, line.packedLotCode])).toEqual([
      ["Candle", true, "BASE1234.A12A0124"],
      ["Diffuser", false, null],
    ]);
  });

  it("prefills nothing when the packages hold several lots for the line", async () => {
    const { packer, returnId } = await lotTracked(["BASE1234.A12A0124", "BASE1234.B07C1124"]);
    const loaded = await getReturn(db, packer, { returnId });
    expect(loaded.lines[0]).toMatchObject({ lotTracked: true, packedLotCode: null });
  });
});

describe("receiveUnannounced", () => {
  /** A Completed order 10234 with 3 candles and 1 diffuser, and no return yet. */
  async function order(spec: OrderSpec = {}) {
    const admin = await createActor(db, ["ADMIN"]);
    const packer = await createActor(db, ["PACKER"]);
    const built = await createOrder(db, {
      status: "COMPLETED",
      number: "10234",
      customerName: "Ada Lovelace",
      lines: [
        { quantity: 3, name: "Candle" },
        { quantity: 1, name: "Diffuser" },
      ],
      ...spec,
    });
    const [candle, diffuser] = built.items.map((item) => item.id) as [string, string];
    return { admin, packer, orderId: built.order.id, candle, diffuser };
  }

  const unannounced = (
    actor: Actor,
    orderId: string,
    lines: UnannouncedLineInput[],
    extra: { note?: string; idempotencyKey?: string } = {},
  ) =>
    receiveUnannounced(db, actor, {
      orderId,
      lines,
      note: extra.note,
      idempotencyKey: extra.idempotencyKey ?? key(),
    });

  it("creates an UNANNOUNCED return with the next RMA number, created and received by the receiver, lines inspected", async () => {
    const { admin, packer, orderId, candle, diffuser } = await order();
    await startReturn(db, admin, {
      orderId,
      lines: [{ orderItemId: diffuser, quantity: 1 }],
      reason: "Changed their mind",
      idempotencyKey: key(),
    });

    const view = await unannounced(packer, orderId, [
      { orderItemId: candle, quantity: 1, condition: "UNOPENED" },
      { orderItemId: candle, quantity: 1, condition: "DAMAGED" },
    ]);

    expect(view).toMatchObject({
      rmaNumber: "R10234-2",
      status: "UNANNOUNCED",
      reason: UNANNOUNCED_REASON,
      prepaidLabel: false,
      receivedAt: expect.any(Date),
    });
    expect(
      view.lines.map((line) => [line.orderItemId, line.quantity, line.condition, line.restock]),
    ).toEqual([
      [candle, 1, "UNOPENED", true],
      [candle, 1, "DAMAGED", false],
    ]);
    const row = await db.returnRequest.findUniqueOrThrow({
      where: { id: view.id },
      include: { items: true },
    });
    expect(row.createdById).toBe(packer.userId);
    expect(row.receivedById).toBe(packer.userId);
    expect(
      row.items.every((item) => item.inspectedById === packer.userId && item.inspectedAt),
    ).toBe(true);
  });

  it("lists under Ready to refund's units: the order's returned quantities count it", async () => {
    const { packer, admin, orderId, candle } = await order();
    await unannounced(packer, orderId, [{ orderItemId: candle, quantity: 2, condition: "OPENED" }]);
    const { lines } = await orderReturns(db, admin, { orderId });
    expect(lines[0]).toMatchObject({
      orderItemId: candle,
      returnedQuantity: 2,
      returnableQuantity: 1,
    });
  });

  it("keeps the receiver's restock choice and lot, and refuses restocking a unit that didn't come", async () => {
    const { packer, orderId, candle, diffuser } = await order();
    const view = await unannounced(packer, orderId, [
      { orderItemId: candle, quantity: 3, condition: "OPENED", restock: true, lotCode: " LOT-1 " },
      { orderItemId: diffuser, quantity: 1, condition: "UNOPENED", restock: false },
    ]);
    expect(view.lines.map((line) => [line.restock, line.lotCode])).toEqual([
      [true, "LOT-1"],
      [false, null],
    ]);
    const second = await order({ number: "10235" });
    await expect(
      unannounced(packer, second.orderId, [
        { orderItemId: second.candle, quantity: 1, condition: "NOT_RECEIVED", restock: true },
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.notReceivedRestock" });
  });

  it("needs a condition on every row", async () => {
    const { packer, orderId, candle } = await order();
    await expect(
      unannounced(packer, orderId, [
        { orderItemId: candle, quantity: 1, condition: null } as unknown as UnannouncedLineInput,
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.conditionMissing" });
  });

  it("applies the start rules: Completed orders, store lines, up to the returnable quantity", async () => {
    const { admin, packer, orderId, candle, diffuser } = await order();
    // Split rows of one line count together.
    await expect(
      unannounced(packer, orderId, [
        { orderItemId: candle, quantity: 2, condition: "UNOPENED" },
        { orderItemId: candle, quantity: 2, condition: "OPENED" },
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.quantity", params: { max: 3 } });

    await startReturn(db, admin, {
      orderId,
      lines: [{ orderItemId: candle, quantity: 2 }],
      reason: "Changed their mind",
      idempotencyKey: key(),
    });
    await expect(
      unannounced(packer, orderId, [{ orderItemId: candle, quantity: 2, condition: "OPENED" }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.quantity", params: { max: 1 } });

    // The diffuser becomes a component of the candle pack: no store line of its own.
    await db.orderItem.update({
      where: { id: diffuser },
      data: { wooLineItemId: null, soldAsId: candle },
    });
    await expect(
      unannounced(packer, orderId, [{ orderItemId: diffuser, quantity: 1, condition: "OPENED" }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.notReturnable" });

    const packing = await order({ number: "10236", status: "PACKING" });
    await expect(
      unannounced(packer, packing.orderId, [
        { orderItemId: packing.candle, quantity: 1, condition: "OPENED" },
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.orderNotCompleted" });
  });

  it("writes the note on the return and audits return.unannounced on the order", async () => {
    const { packer, orderId, candle } = await order();
    const view = await unannounced(
      packer,
      orderId,
      [{ orderItemId: candle, quantity: 1, condition: "DAMAGED" }],
      { note: " Box crushed, no paperwork " },
    );
    const notes = await db.note.findMany({ where: { returnId: view.id } });
    expect(notes).toMatchObject([
      {
        orderId,
        content: "Box crushed, no paperwork",
        visibility: "INTERNAL",
        authorId: packer.userId,
      },
    ]);
    const audit = await db.auditEvent.findMany({
      where: { entityType: "ReturnRequest", entityId: view.id },
    });
    expect(audit).toMatchObject([
      {
        action: "return.unannounced",
        orderId,
        after: expect.objectContaining({ rmaNumber: "R10234-1", status: "UNANNOUNCED" }),
      },
    ]);
  });

  it("replays a repeated request instead of creating a second return", async () => {
    const { packer, orderId, candle } = await order();
    const lines = [{ orderItemId: candle, quantity: 1, condition: "OPENED" as const }];
    const first = await unannounced(packer, orderId, lines, { idempotencyKey: "same" });
    const again = await unannounced(packer, orderId, lines, { idempotencyKey: "same" });
    expect(again.id).toBe(first.id);
    expect(await db.returnRequest.count({ where: { orderId } })).toBe(1);
  });

  it("allows Admins and Packers", async () => {
    const { admin, packer, orderId, candle, diffuser } = await order();
    const byPacker = await unannounced(packer, orderId, [
      { orderItemId: candle, quantity: 1, condition: "OPENED" },
    ]);
    const byAdmin = await unannounced(admin, orderId, [
      { orderItemId: diffuser, quantity: 1, condition: "OPENED" },
    ]);
    expect([byPacker.rmaNumber, byAdmin.rmaNumber]).toEqual(["R10234-1", "R10234-2"]);
  });

  it.each(["PICKER", "QA", "SHIPPER"] as const)("is forbidden to %s", async (role) => {
    const { orderId, candle } = await order();
    const actor = await createActor(db, [role]);
    await expect(
      unannounced(actor, orderId, [{ orderItemId: candle, quantity: 1, condition: "OPENED" }]),
    ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
    expect(await db.returnRequest.count()).toBe(0);
  });
});
