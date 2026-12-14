import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import type { Actor } from "../permissions";
import { getReturn, orderReturns } from "./queries";
import { startReturn, updateReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const reason = "Wrong scent";
let keys = 0;
const key = () => {
  keys += 1;
  return `return-key-${keys}`;
};

/** A Completed order (number 10234) with a 3-unit and a 1-unit line, and an admin. */
async function setup(spec: OrderSpec = {}, roles: Actor["roles"] = ["ADMIN"]) {
  const actor = await createActor(db, roles);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    lines: [
      { quantity: 3, name: "Candle" },
      { quantity: 1, name: "Diffuser" },
    ],
    ...spec,
  });
  const [candle, diffuser] = built.items.map((item) => item.id) as [string, string];
  return { actor, ...built, candle, diffuser };
}

const start = (actor: Actor, orderId: string, lines: { orderItemId: string; quantity: number }[]) =>
  startReturn(db, actor, { orderId, lines, reason, idempotencyKey: key() });

describe("startReturn", () => {
  it("opens an APPROVED return with the order's first RMA number, then the next", async () => {
    const { actor, order, candle } = await setup();

    const first = await start(actor, order.id, [{ orderItemId: candle, quantity: 2 }]);
    expect(first).toMatchObject({
      rmaNumber: "R10234-1",
      status: "APPROVED",
      reason,
      prepaidLabel: false,
      prepaidReason: null,
      orderNumber: "10234",
      lines: [
        { orderItemId: candle, name: "Candle", quantity: 2, condition: null, restock: false },
      ],
    });
    expect(first.createdBy).not.toBeNull();

    const second = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    expect(second.rmaNumber).toBe("R10234-2");
  });

  it("records who pays return shipping and why", async () => {
    const { actor, order, candle } = await setup();
    const view = await startReturn(db, actor, {
      orderId: order.id,
      lines: [{ orderItemId: candle, quantity: 1 }],
      reason,
      prepaidLabel: true,
      prepaidReason: " Our error ",
      idempotencyKey: key(),
    });
    expect(view).toMatchObject({ prepaidLabel: true, prepaidReason: "Our error" });
  });

  it("refuses prepaid shipping without a reason", async () => {
    const { actor, order, candle } = await setup();
    await expect(
      startReturn(db, actor, {
        orderId: order.id,
        lines: [{ orderItemId: candle, quantity: 1 }],
        reason,
        prepaidLabel: true,
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({
      messageKey: "errors.validation",
      fields: { prepaidReason: "errors.field.required" },
    });
  });

  it("asks for at most the returnable quantity: voided units and open returns don't count", async () => {
    const { actor, order, candle } = await setup({
      lines: [{ quantity: 4, voids: [{ quantity: 1 }, { quantity: 1, undone: true }] }],
    });
    // 4 ordered, 1 voided: 3 returnable.
    await start(actor, order.id, [{ orderItemId: candle, quantity: 2 }]);

    await expect(
      start(actor, order.id, [{ orderItemId: candle, quantity: 2 }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.quantity", params: { max: 1 } });
    const last = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    expect(last.rmaNumber).toBe("R10234-2");
  });

  it("gives a cancelled return's units back", async () => {
    const { actor, order, candle } = await setup();
    const first = await start(actor, order.id, [{ orderItemId: candle, quantity: 3 }]);
    await db.returnRequest.update({ where: { id: first.id }, data: { status: "REJECTED" } });

    const again = await start(actor, order.id, [{ orderItemId: candle, quantity: 3 }]);
    expect(again.rmaNumber).toBe("R10234-2");
  });

  it("still counts a return refused after its parcel came back", async () => {
    const { actor, order, candle } = await setup();
    const first = await start(actor, order.id, [{ orderItemId: candle, quantity: 3 }]);
    await db.returnRequest.update({
      where: { id: first.id },
      data: { status: "REJECTED", receivedAt: new Date() },
    });

    await expect(
      start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.quantity" });
  });

  it("refuses a line chosen twice in one return", async () => {
    const { actor, order, candle } = await setup();
    await expect(
      start(actor, order.id, [
        { orderItemId: candle, quantity: 2 },
        { orderItemId: candle, quantity: 2 },
      ]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.duplicateLine" });
  });

  it.each(["PENDING", "READY", "CANCELLED"] as const)("refuses a %s order", async (status) => {
    const { actor, order, candle } = await setup({ status });
    await expect(
      start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.orderNotCompleted" });
  });

  it("refuses a kit component or an inserted line, and a line of another order", async () => {
    const { actor, order, candle, diffuser } = await setup();
    // The diffuser becomes a component of the candle pack: no store line of its own.
    await db.orderItem.update({
      where: { id: diffuser },
      data: { wooLineItemId: null, soldAsId: candle },
    });
    await expect(
      start(actor, order.id, [{ orderItemId: diffuser, quantity: 1 }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.notReturnable" });

    const other = await createOrder(db, { status: "COMPLETED" });
    await expect(
      start(actor, order.id, [{ orderItemId: other.items[0]?.id as string, quantity: 1 }]),
    ).rejects.toMatchObject({ messageKey: "errors.returns.notReturnable" });
  });

  it("is idempotent: a replay gives the same return and opens no second one", async () => {
    const { actor, order, candle } = await setup();
    const input = {
      orderId: order.id,
      lines: [{ orderItemId: candle, quantity: 1 }],
      reason,
      idempotencyKey: key(),
    };
    const first = await startReturn(db, actor, input);
    const replay = await startReturn(db, actor, input);
    expect(replay.id).toBe(first.id);
    expect(await db.returnRequest.count()).toBe(1);
  });

  it("shows in the order's history", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    const audit = await db.auditEvent.findFirst({
      where: { entityType: "ReturnRequest", entityId: view.id },
    });
    expect(audit).toMatchObject({
      action: "return.start",
      orderId: order.id,
      actorId: actor.userId,
    });
  });

  it.each(["PACKER", "QA", "SHIPPER", "PICKER"] as const)("is forbidden to %s", async (role) => {
    const { order, candle } = await setup();
    const actor = await createActor(db, [role]);
    await expect(
      start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]),
    ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
  });
});

describe("startReturn from a customer-reported issue", () => {
  const issue = (
    orderId: string,
    data: { customerReported?: boolean; orderItemId?: string } = {},
  ) =>
    db.qualityIssue.create({
      data: {
        orderId,
        type: "WRONG_ITEM",
        severity: "MAJOR",
        description: "Got lavender, ordered cedar",
        discoveredStage: "CUSTOMER",
        customerReported: true,
        ...data,
      },
    });

  const fromIssue = (actor: Actor, orderId: string, issueId: string, orderItemId: string) =>
    startReturn(db, actor, {
      orderId,
      issueId,
      lines: [{ orderItemId, quantity: 1 }],
      reason,
      idempotencyKey: key(),
    });

  it("links the issue and records it in the audit", async () => {
    const { actor, order, candle } = await setup();
    const reported = await issue(order.id, { orderItemId: candle });

    const view = await fromIssue(actor, order.id, reported.id, candle);
    expect(view.qualityIssueId).toBe(reported.id);
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.qualityIssueId).toBe(reported.id);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: view.id, action: "return.start" },
    });
    expect(audit.after).toMatchObject({ qualityIssueId: reported.id });
  });

  it("refuses an issue from another order", async () => {
    const { actor, order, candle } = await setup();
    const other = await createOrder(db, { status: "COMPLETED", lines: [{ quantity: 1 }] });
    const elsewhere = await issue(other.order.id);
    await expect(fromIssue(actor, order.id, elsewhere.id, candle)).rejects.toMatchObject({
      messageKey: "errors.returns.issueNotReturnable",
    });
  });

  it("refuses an issue the customer didn't report", async () => {
    const { actor, order, candle } = await setup();
    const internal = await issue(order.id, { customerReported: false });
    await expect(fromIssue(actor, order.id, internal.id, candle)).rejects.toMatchObject({
      messageKey: "errors.returns.issueNotReturnable",
    });
    expect(await db.returnRequest.count()).toBe(0);
  });

  it("leaves the issue empty when started from the order", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    expect(view.qualityIssueId).toBeNull();
  });
});

describe("updateReturn", () => {
  it("replaces the lines, reason and prepaid choice of an APPROVED return", async () => {
    const { actor, order, candle, diffuser } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 3 }]);

    const updated = await updateReturn(db, actor, {
      returnId: view.id,
      lines: [{ orderItemId: diffuser, quantity: 1 }],
      reason: "Changed mind",
      prepaidLabel: true,
      prepaidReason: "Damaged in transit",
    });
    expect(updated).toMatchObject({
      rmaNumber: "R10234-1",
      reason: "Changed mind",
      prepaidLabel: true,
      prepaidReason: "Damaged in transit",
      lines: [{ orderItemId: diffuser, quantity: 1 }],
    });
    expect(
      await db.auditEvent.count({ where: { entityId: view.id, action: "return.update" } }),
    ).toBe(1);
  });

  it("checks the returnable quantity without the return's own units", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 2 }]);
    const updated = await updateReturn(db, actor, {
      returnId: view.id,
      lines: [{ orderItemId: candle, quantity: 3 }],
      reason,
    });
    expect(updated.lines[0]?.quantity).toBe(3);
  });

  it.each(["RECEIVED", "INSPECTED", "CLOSED", "REJECTED"] as const)(
    "refuses a %s return",
    async (status) => {
      const { actor, order, candle } = await setup();
      const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
      await db.returnRequest.update({ where: { id: view.id }, data: { status } });
      await expect(
        updateReturn(db, actor, {
          returnId: view.id,
          lines: [{ orderItemId: candle, quantity: 1 }],
          reason,
        }),
      ).rejects.toMatchObject({ messageKey: "errors.returns.notEditable" });
    },
  );

  it("is forbidden to a packer", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    const packer = await createActor(db, ["PACKER"]);
    await expect(
      updateReturn(db, packer, {
        returnId: view.id,
        lines: [{ orderItemId: candle, quantity: 1 }],
        reason,
      }),
    ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
  });
});

describe("reads", () => {
  it("lists the order's returns and each store line's returned and returnable units", async () => {
    const { actor, order, candle, diffuser } = await setup();
    await start(actor, order.id, [{ orderItemId: candle, quantity: 2 }]);

    const reader = await createActor(db, ["PICKER"]);
    const view = await orderReturns(db, reader, { orderId: order.id });
    expect(view.canStart).toBe(true);
    expect(view.returns).toMatchObject([{ rmaNumber: "R10234-1", status: "APPROVED", units: 2 }]);
    expect(view.lines).toEqual([
      expect.objectContaining({ orderItemId: candle, returnedQuantity: 2, returnableQuantity: 1 }),
      expect.objectContaining({
        orderItemId: diffuser,
        returnedQuantity: 0,
        returnableQuantity: 1,
      }),
    ]);
  });

  it("can't start on an order that isn't Completed", async () => {
    const { order } = await setup({ status: "PACKING" });
    const reader = await createActor(db, ["PICKER"]);
    expect((await orderReturns(db, reader, { orderId: order.id })).canStart).toBe(false);
  });

  it("gives one return to anyone who can read orders", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    const reader = await createActor(db, ["PACKER"]);
    expect(await getReturn(db, reader, { returnId: view.id })).toEqual(view);
    await expect(getReturn(db, reader, { returnId: crypto.randomUUID() })).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("is forbidden without order.read", async () => {
    const { actor, order, candle } = await setup();
    const view = await start(actor, order.id, [{ orderItemId: candle, quantity: 1 }]);
    const nobody = await createActor(db, []);
    await expect(getReturn(db, nobody, { returnId: view.id })).rejects.toMatchObject({
      messageKey: "errors.forbidden",
    });
    await expect(orderReturns(db, nobody, { orderId: order.id })).rejects.toMatchObject({
      messageKey: "errors.forbidden",
    });
  });
});
