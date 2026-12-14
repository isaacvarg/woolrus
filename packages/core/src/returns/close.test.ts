import type { ReceiveLineInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { Actor } from "../permissions";
import { rejectReturn } from "./cancel";
import { closeReturn, restockOnlyCalls } from "./close";
import { receiveReturn } from "./receive";
import { makeReturnRefund, refundReturn } from "./refund";
import { startReturn } from "./service";

// SPEC-returns #374: closing an inspected return without a refund, and rejecting it. Either way the
// restock lines go back to stock through one 0-amount WooCommerce refund with `restock_items`.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'return.refund'`);
});

const key = () => crypto.randomUUID();

/**
 * A Completed order 10234 in the fake store and in Woolrus: 3 candles, 1 diffuser. Its return
 * R10234-1 is inspected: by default 1 candle Unopened and 1 Opened kept to restock, 1 candle
 * Damaged, the diffuser Not received.
 */
async function setup(
  rows: ((ids: { candle: string; diffuser: string }) => ReceiveLineInput[]) | null = null,
  { status = "INSPECTED" as "INSPECTED" | "UNANNOUNCED" } = {},
) {
  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "8.00", stock_quantity: 10 });
  const diffuser = store.addProduct({ name: "Diffuser", price: "24.00", stock_quantity: 5 });
  const woo = store.addOrder({
    status: "completed",
    total: "53.00",
    lines: [
      { product: candle.id, quantity: 3 },
      { product: diffuser.id, quantity: 1 },
    ],
  });
  const admin = await createActor(db, ["ADMIN"]);
  const packer = await createActor(db, ["PACKER"]);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    lines: [
      { quantity: 3, name: "Candle" },
      { quantity: 1, name: "Diffuser" },
    ],
  });
  await db.order.update({
    where: { id: built.order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
  });
  const [candleItem, diffuserItem] = built.items.map((item) => item.id) as [string, string];
  for (const [index, id] of [candleItem, diffuserItem].entries()) {
    await db.orderItem.update({
      where: { id },
      data: { wooLineItemId: woo.lineItems[index]?.id as number },
    });
  }
  const view = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [
      { orderItemId: candleItem, quantity: 3 },
      { orderItemId: diffuserItem, quantity: 1 },
    ],
    reason: "Wrong scent",
    idempotencyKey: key(),
  });
  await receiveReturn(db, packer, {
    returnId: view.id,
    lines: rows?.({ candle: candleItem, diffuser: diffuserItem }) ?? [
      { orderItemId: candleItem, quantity: 1, condition: "UNOPENED" },
      { orderItemId: candleItem, quantity: 1, condition: "OPENED", restock: true },
      { orderItemId: candleItem, quantity: 1, condition: "DAMAGED" },
      { orderItemId: diffuserItem, quantity: 1, condition: "NOT_RECEIVED" },
    ],
    done: true,
    idempotencyKey: key(),
  });
  if (status === "UNANNOUNCED") {
    await db.returnRequest.update({ where: { id: view.id }, data: { status } });
  }
  return {
    store,
    admin,
    packer,
    woo,
    candle,
    diffuser,
    returnId: view.id,
    orderId: built.order.id,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const close = (s: Setup, actor: Actor = s.admin, reason = "Used, outside the policy") =>
  closeReturn(db, actor, { returnId: s.returnId, reason });

const reject = (s: Setup, actor: Actor = s.admin, reason = "Used, outside the policy") =>
  rejectReturn(db, actor, { returnId: s.returnId, reason }, { providers: [] });

const rows = (returnId: string) =>
  db.returnRefund.findMany({ where: { returnId }, orderBy: { seq: "asc" } });

async function runJobs(s: Setup) {
  for (const row of await rows(s.returnId)) {
    await makeReturnRefund(db, s.store, { refundId: row.id });
  }
}

describe("restockOnlyCalls", () => {
  it("joins the restock rows of one WooCommerce line into one 0-amount call", () => {
    expect(
      restockOnlyCalls([
        { quantity: 1, restock: true, wooLineItemId: 7 },
        { quantity: 2, restock: true, wooLineItemId: 7 },
        { quantity: 1, restock: false, wooLineItemId: 7 },
        { quantity: 1, restock: true, wooLineItemId: 8 },
      ]),
    ).toEqual([
      {
        seq: 1,
        restockItems: true,
        amountCents: 0,
        shippingCents: 0,
        lines: [
          { wooLineItemId: 7, quantity: 3, refundCents: 0, taxes: [] },
          { wooLineItemId: 8, quantity: 1, refundCents: 0, taxes: [] },
        ],
      },
    ]);
  });

  it("makes no call when nothing restocks", () => {
    expect(restockOnlyCalls([{ quantity: 1, restock: false, wooLineItemId: 7 }])).toEqual([]);
  });
});

describe.each([
  ["closeReturn", close, "CLOSED", "return.close"],
  ["rejectReturn", reject, "REJECTED", "return.reject"],
] as const)("%s", (_, end, status, action) => {
  it(`moves an inspected return to ${status} with the reason, and restocks exactly the restock lines with no money`, async () => {
    const s = await setup();
    const now = Date.now();
    const view = await end(s);

    expect(view).toMatchObject({ status, closedReason: "Used, outside the policy" });
    const ret = await db.returnRequest.findUniqueOrThrow({ where: { id: s.returnId } });
    expect(ret.closedById).toBe(s.admin.userId);
    expect(ret.closedAt?.getTime()).toBeGreaterThanOrEqual(now - 1000);
    expect((await rows(s.returnId)).map((r) => [r.seq, r.restockItems, r.amountCents])).toEqual([
      [1, true, 0],
    ]);
    // Nothing reaches the store before the job runs.
    expect(s.store.refundsOf(s.woo.id)).toEqual([]);

    await runJobs(s);
    const made = s.store.refundsOf(s.woo.id);
    expect(made.map((r) => [r.amount, r.restock_items, r.reason])).toEqual([
      ["0.00", true, "Used, outside the policy [Woolrus R10234-1/1]"],
    ]);
    expect(made[0]?.line_items).toMatchObject([{ id: s.woo.lineItems[0]?.id, quantity: 2 }]);
    expect(s.store.stockOf(s.candle.id)).toBe(12);
    expect(s.store.stockOf(s.diffuser.id)).toBe(5);

    const after = await db.returnRequest.findUniqueOrThrow({
      where: { id: s.returnId },
      include: { items: true },
    });
    expect(after.status).toBe(status);
    expect(after.items.map((i) => [i.condition, i.restockedAt !== null]).sort()).toEqual([
      ["DAMAGED", false],
      ["NOT_RECEIVED", false],
      ["OPENED", true],
      ["UNOPENED", true],
    ]);
    const audits = await db.auditEvent.findMany({
      where: { entityId: s.returnId, action: { in: ["return.close", "return.reject"] } },
    });
    expect(audits.map((a) => [a.action, a.after])).toEqual([
      [
        action,
        { rmaNumber: "R10234-1", status, reason: "Used, outside the policy", restockUnits: 2 },
      ],
    ]);
  });

  it("makes no refund at all when nothing restocks, from an Unannounced return", async () => {
    const s = await setup(
      (ids) => [
        { orderItemId: ids.candle, quantity: 3, condition: "DAMAGED" },
        { orderItemId: ids.diffuser, quantity: 1, condition: "NOT_RECEIVED" },
      ],
      { status: "UNANNOUNCED" },
    );
    expect(await end(s)).toMatchObject({ status, refunds: [] });
    expect(await rows(s.returnId)).toEqual([]);
  });

  it("needs a reason", async () => {
    const s = await setup();
    await expect(end(s, s.admin, "  ")).rejects.toMatchObject({ messageKey: "errors.validation" });
  });

  it("refuses a return whose refund has started", async () => {
    const s = await setup();
    await refundReturn(db, s.admin, {
      returnId: s.returnId,
      lines: (await db.returnItem.findMany({ where: { returnId: s.returnId } })).map((i) => ({
        returnItemId: i.id,
        amountCents: 0,
      })),
      reason: "Restock only",
      idempotencyKey: key(),
    });
    await expect(end(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
  });

  it("refuses a return that is already closed", async () => {
    const s = await setup();
    await end(s);
    await expect(end(s)).rejects.toMatchObject({ messageKey: "errors.returns.illegalTransition" });
  });

  it.each(["PACKER", "PICKER", "QA", "SHIPPER"] as const)("refuses %s", async (role) => {
    const s = await setup();
    const actor = await createActor(db, [role]);
    await expect(end(s, actor)).rejects.toMatchObject({ messageKey: "errors.forbidden" });
  });

  it("allows an admin", async () => {
    const s = await setup();
    await expect(end(s)).resolves.toMatchObject({ id: s.returnId, status });
  });
});

describe("closeReturn", () => {
  it("refuses a return that hasn't been inspected", async () => {
    const s = await setup();
    await db.returnRequest.update({ where: { id: s.returnId }, data: { status: "RECEIVED" } });
    await expect(close(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });
});
