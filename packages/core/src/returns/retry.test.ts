import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { Actor } from "../permissions";
import { receiveReturn } from "./receive";
import { makeReturnRefund, refundReturn } from "./refund";
import { retryRefund } from "./retry";
import { startReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'return.refund'`);
});

const key = () => crypto.randomUUID();

/**
 * A Completed order 10301 for 2 candles at 8.00 (no tax, no shipping), in the fake store and in
 * Woolrus. Its return comes back Unopened and restocks, and the admin refunds 16.00: one call.
 */
async function setup() {
  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "8.00", stock_quantity: 10 });
  const woo = store.addOrder({
    status: "completed",
    total: "16.00",
    lines: [{ product: candle.id, quantity: 2 }],
  });
  const admin = await createActor(db, ["ADMIN"]);
  const packer = await createActor(db, ["PACKER"]);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10301",
    lines: [{ quantity: 2, name: "Candle" }],
  });
  await db.order.update({
    where: { id: built.order.id },
    data: { wooOrderId: woo.id, rawPayload: woo.raw as never },
  });
  const itemId = built.items[0]?.id as string;
  await db.orderItem.update({
    where: { id: itemId },
    data: { wooLineItemId: woo.lineItems[0]?.id as number },
  });
  const started = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [{ orderItemId: itemId, quantity: 2 }],
    reason: "Wrong scent",
    idempotencyKey: key(),
  });
  const inspected = await receiveReturn(db, packer, {
    returnId: started.id,
    lines: [{ orderItemId: itemId, quantity: 2, condition: "UNOPENED" }],
    done: true,
    idempotencyKey: key(),
  });
  const view = await refundReturn(db, admin, {
    returnId: started.id,
    lines: [{ returnItemId: inspected.lines[0]?.id as string, amountCents: 1600 }],
    shippingCents: 0,
    reason: "Wrong scent",
    idempotencyKey: key(),
  });
  const refundId = view.refunds[0]?.id as string;
  const run = (options: { finalAttempt?: boolean } = {}) =>
    makeReturnRefund(db, store, { refundId }, options);
  return { store, admin, packer, woo, candle, returnId: started.id, refundId, run };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Lets the call fail as the gateway declining it. */
async function decline(s: Setup) {
  s.store.failNext("createRefund", new StoreError("rejected", "declined", 500));
  expect(await s.run()).toMatchObject({ outcome: "failed" });
}

const retry = (s: Setup, actor?: Actor, refundId = s.refundId) =>
  retryRefund(db, actor ?? s.admin, { returnId: s.returnId, refundId });

const queued = async () =>
  (
    await db.$queryRawUnsafe<{ data: { refundId: string } }[]>(
      `SELECT data FROM pgboss.job WHERE name = 'return.refund'`,
    )
  ).map((j) => j.data.refundId);

describe("retryRefund", () => {
  it("shows a declined refund FAILED with its key on the return", async () => {
    const s = await setup();
    await decline(s);
    const view = await db.returnRequest.findUniqueOrThrow({
      where: { id: s.returnId },
      select: { status: true, refunds: { select: { status: true, error: true } } },
    });
    expect(view).toEqual({
      status: "INSPECTED",
      refunds: [{ status: "FAILED", error: "errors.returns.refundDeclined" }],
    });
  });

  it("puts a failed call back to PENDING with its job, then refunds and closes the return", async () => {
    const s = await setup();
    await decline(s);

    const view = await retry(s);
    expect(view.refunds).toEqual([
      expect.objectContaining({ id: s.refundId, status: "PENDING", error: null }),
    ]);
    expect(await queued()).toEqual([s.refundId, s.refundId]);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: s.returnId, action: "return.refund.retry" },
    });
    expect(audit.after).toMatchObject({ rmaNumber: view.rmaNumber, seq: 1 });

    expect(await s.run()).toMatchObject({ outcome: "succeeded", closed: true });
    expect(s.store.refundsOf(s.woo.id)).toHaveLength(1);
    expect(s.store.stockOf(s.candle.id)).toBe(12);
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.returnId } })).status).toBe(
      "CLOSED",
    );
  });

  it("finds a refund whose response was lost on the last attempt, instead of refunding twice", async () => {
    const s = await setup();
    s.store.loseNextRefundResponse(new StoreError("unreachable", "timeout"));
    expect(await s.run({ finalAttempt: true })).toEqual({
      outcome: "failed",
      messageKey: "errors.sync.unreachable",
    });
    expect(s.store.refundsOf(s.woo.id)).toHaveLength(1);

    await retry(s);
    expect(await s.run()).toEqual({
      outcome: "succeeded",
      wooRefundId: s.store.refundsOf(s.woo.id)[0]?.id,
      closed: true,
    });
    expect(s.store.refundsOf(s.woo.id)).toHaveLength(1);
    expect(s.store.stockOf(s.candle.id)).toBe(12);
  });

  it("refuses a call that hasn't failed", async () => {
    const s = await setup();
    await expect(retry(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundNotFailed" });
    await s.run();
    await expect(retry(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundNotFailed" });
  });

  it("refuses once the return is closed or rejected", async () => {
    const s = await setup();
    await decline(s);
    await db.returnRequest.update({ where: { id: s.returnId }, data: { status: "CLOSED" } });
    await expect(retry(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
    await db.returnRequest.update({ where: { id: s.returnId }, data: { status: "REJECTED" } });
    await expect(retry(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });

  it("doesn't find another return's refund", async () => {
    const s = await setup();
    await decline(s);
    await expect(
      retryRefund(db, s.admin, { returnId: crypto.randomUUID(), refundId: s.refundId }),
    ).rejects.toMatchObject({ messageKey: "errors.notFound" });
  });
});

describe("permissions", () => {
  it.each(["PACKER", "PICKER", "QA", "SHIPPER"] as const)(
    "refuses retryRefund to %s",
    async (role) => {
      const s = await setup();
      await decline(s);
      const actor = await createActor(db, [role]);
      await expect(retry(s, actor)).rejects.toMatchObject({ messageKey: "errors.forbidden" });
    },
  );

  it("lets an admin retry", async () => {
    const s = await setup();
    await decline(s);
    await expect(retry(s)).resolves.toMatchObject({ id: s.returnId });
  });
});
