import type { ReceiveLineInput, ReturnStatus } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import type { Actor } from "../permissions";
import { getReturn } from "./queries";
import { findReturnable, receiveReturn } from "./receive";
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
    });
  });

  it("finds nothing for an unknown number", async () => {
    const { packer } = await setup();
    expect(await findReturnable(db, packer, { q: "R10234-9" })).toEqual({ return: null });
  });

  it.each(["PICKER", "QA", "SHIPPER"] as const)("is forbidden to %s", async (role) => {
    await setup();
    const actor = await createActor(db, [role]);
    await expect(findReturnable(db, actor, { q: "R10234-1" })).rejects.toMatchObject({
      messageKey: "errors.forbidden",
    });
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

  it("prefills nothing when the packages hold several lots for the line", async () => {
    const { packer, returnId } = await lotTracked(["BASE1234.A12A0124", "BASE1234.B07C1124"]);
    const loaded = await getReturn(db, packer, { returnId });
    expect(loaded.lines[0]).toMatchObject({ lotTracked: true, packedLotCode: null });
  });
});
