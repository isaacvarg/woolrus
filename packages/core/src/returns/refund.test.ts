import type { ReceiveLineInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { Actor } from "../permissions";
import { receiveReturn } from "./receive";
import {
  amountTotal,
  makeReturnRefund,
  planRefundCalls,
  proposeLine,
  refundProposal,
  refundReturn,
  scaleAmount,
} from "./refund";
import { startReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'return.refund'`);
});

const key = () => crypto.randomUUID();

/**
 * A Completed order 10234 in the fake store and in Woolrus: 3 candles at 8.00 taxed at two rates
 * (1.98 + 0.50 on the line), 1 diffuser at 24.00 (1.98 tax), 5.00 flat-rate shipping. Total 58.46.
 * Its return R10234-1 for all four units is inspected: 2 candles Unopened (restock), 1 candle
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
    total: "58.46",
    lines: [
      {
        product: candle.id,
        quantity: 3,
        total_tax: "2.48",
        taxes: [
          { id: 1, total: "1.98", subtotal: "1.98" },
          { id: 2, total: "0.5", subtotal: "0.5" },
        ],
      },
      {
        product: diffuser.id,
        quantity: 1,
        total_tax: "1.98",
        taxes: [{ id: 1, total: "1.98", subtotal: "1.98" }],
      },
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
  const inspected = await receiveReturn(db, packer, {
    returnId: view.id,
    lines: rows?.({ candle: candleItem, diffuser: diffuserItem }) ?? [
      { orderItemId: candleItem, quantity: 2, condition: "UNOPENED" },
      { orderItemId: candleItem, quantity: 1, condition: "DAMAGED" },
      { orderItemId: diffuserItem, quantity: 1, condition: "NOT_RECEIVED" },
    ],
    done: true,
    idempotencyKey: key(),
  });
  if (status === "UNANNOUNCED") {
    await db.returnRequest.update({ where: { id: view.id }, data: { status } });
  }
  const byRow = (name: string, condition: string) =>
    inspected.lines.find((l) => l.name === name && l.condition === condition)?.id as string;
  return {
    store,
    admin,
    packer,
    woo,
    candle,
    diffuser,
    candleItem,
    diffuserItem,
    returnId: view.id,
    orderId: built.order.id,
    byRow,
    /** A refund made by hand in the store, then synced into Woolrus. */
    async refundByHand(amount: string) {
      const synced = store.refundOrder(woo.id, amount, "By hand");
      await db.order.update({
        where: { id: built.order.id },
        data: { rawPayload: synced.raw as never },
      });
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

type Line = { returnItemId: string; amountCents: number };

/** The default return's lines at their proposals, or at `cents` by row. */
const linesOf = (s: Setup, cents: Partial<Record<string, number>> = {}) => [
  { returnItemId: s.byRow("Candle", "UNOPENED"), amountCents: cents.unopened ?? 1765 },
  { returnItemId: s.byRow("Candle", "DAMAGED"), amountCents: cents.damaged ?? 883 },
  { returnItemId: s.byRow("Diffuser", "NOT_RECEIVED"), amountCents: cents.notReceived ?? 0 },
];

const refund = (s: Setup, input: Partial<Parameters<typeof refundReturn>[2]> = {}, actor?: Actor) =>
  refundReturn(db, actor ?? s.admin, {
    returnId: s.returnId,
    lines: linesOf(s),
    shippingCents: 0,
    reason: "Customer returned the wrong scent",
    idempotencyKey: key(),
    ...input,
  });

const rows = (returnId: string) =>
  db.returnRefund.findMany({ where: { returnId }, orderBy: { seq: "asc" } });

const queued = async () =>
  (
    await db.$queryRawUnsafe<{ data: { refundId: string } }[]>(
      `SELECT data FROM pgboss.job WHERE name = 'return.refund'`,
    )
  ).map((j) => j.data.refundId);

/** Runs every PENDING refund's job once, in order. */
async function runJobs(s: Setup, options: { finalAttempt?: boolean } = {}) {
  const results = [];
  for (const row of await rows(s.returnId)) {
    results.push(await makeReturnRefund(db, s.store, { refundId: row.id }, options));
  }
  return results;
}

describe("amounts", () => {
  const line = {
    id: 7,
    quantity: 3,
    netCents: 2400,
    taxes: [
      { id: 1, cents: 198 },
      { id: 2, cents: 50 },
    ],
  };

  it("splits a line's total and each tax by units, and all units give back the line exactly", () => {
    expect(proposeLine(line, 2)).toEqual({
      netCents: 1600,
      taxes: [
        { id: 1, cents: 132 },
        { id: 2, cents: 33 },
      ],
    });
    expect(proposeLine(line, 1)).toEqual({
      netCents: 800,
      taxes: [
        { id: 1, cents: 66 },
        { id: 2, cents: 17 },
      ],
    });
    expect(proposeLine(line, 3)).toEqual({ netCents: 2400, taxes: line.taxes });
    expect(amountTotal(proposeLine(line, 3))).toBe(2648);
  });

  it("lowers an amount keeping its tax share, the parts adding up to the cent", () => {
    const full = proposeLine(line, 1);
    const lowered = scaleAmount(full, 800);
    expect(lowered).toEqual({
      netCents: 725,
      taxes: [
        { id: 1, cents: 60 },
        { id: 2, cents: 15 },
      ],
    });
    expect(amountTotal(lowered)).toBe(800);
    expect(scaleAmount(full, 0)).toEqual({
      netCents: 0,
      taxes: [
        { id: 1, cents: 0 },
        { id: 2, cents: 0 },
      ],
    });
    expect(scaleAmount(full, 883)).toBe(full);
  });

  it("plans one call for restock lines only, and puts shipping in the second when both exist", () => {
    const amount = (cents: number) => ({ netCents: cents, taxes: [] });
    const restock = { wooLineItemId: 1, quantity: 2, amount: amount(1600), restock: true };
    const other = { wooLineItemId: 2, quantity: 1, amount: amount(800), restock: false };
    const zero = { wooLineItemId: 3, quantity: 1, amount: amount(0), restock: false };
    const shipping = { wooLineItemId: 9, ...amount(500) };

    expect(planRefundCalls([restock], null)).toEqual([
      expect.objectContaining({ seq: 1, restockItems: true, amountCents: 1600, shippingCents: 0 }),
    ]);
    expect(planRefundCalls([restock], shipping)).toEqual([
      expect.objectContaining({
        seq: 1,
        restockItems: true,
        amountCents: 2100,
        shippingCents: 500,
      }),
    ]);
    const both = planRefundCalls([restock, other, zero], shipping);
    expect(both.map((c) => [c.seq, c.restockItems, c.amountCents, c.shippingCents])).toEqual([
      [1, true, 1600, 0],
      [2, false, 1300, 500],
    ]);
    expect(both[1]?.lines.map((l) => [l.wooLineItemId, l.quantity])).toEqual([
      [2, 1],
      [9, 0],
    ]);
    expect(planRefundCalls([zero], null)).toEqual([]);
    expect(planRefundCalls([zero], shipping)).toEqual([
      expect.objectContaining({ seq: 1, restockItems: false, amountCents: 500 }),
    ]);
  });

  it("sends a line split by lot or condition once per call, its units and cents summed", () => {
    // WooCommerce keys refund lines by id: a second entry with the same id replaces the first.
    const taxed = (net: number, tax: number) => ({ netCents: net, taxes: [{ id: 1, cents: tax }] });
    const lotA = { wooLineItemId: 1, quantity: 2, amount: taxed(1600, 132), restock: true };
    const lotB = { wooLineItemId: 1, quantity: 1, amount: taxed(800, 66), restock: true };
    const damagedA = { wooLineItemId: 2, quantity: 1, amount: taxed(500, 40), restock: false };
    const damagedB = { wooLineItemId: 2, quantity: 1, amount: taxed(500, 41), restock: false };

    const calls = planRefundCalls([lotA, damagedA, lotB, damagedB], null);
    expect(calls.map((c) => [c.restockItems, c.amountCents, c.lines])).toEqual([
      [
        true,
        2598,
        [{ wooLineItemId: 1, quantity: 3, refundCents: 2400, taxes: [{ id: 1, cents: 198 }] }],
      ],
      [
        false,
        1081,
        [{ wooLineItemId: 2, quantity: 2, refundCents: 1000, taxes: [{ id: 1, cents: 81 }] }],
      ],
    ]);
  });
});

describe("refundProposal", () => {
  it("proposes each row's units at the price paid with both taxes, Not received at 0, shipping 0", async () => {
    const s = await setup();
    const proposal = await refundProposal(db, s.admin, { returnId: s.returnId });
    expect(proposal).toMatchObject({
      currency: "USD",
      shippingMaxCents: 500,
      refundableCents: 5846,
    });
    expect(proposal.lines.map((l) => [l.name, l.condition, l.restock, l.proposedCents])).toEqual([
      ["Candle", "UNOPENED", true, 1765],
      ["Candle", "DAMAGED", false, 883],
      ["Diffuser", "NOT_RECEIVED", false, 0],
    ]);
  });

  it("matches the WooCommerce line total and taxes to the cent when every unit comes back", async () => {
    const s = await setup((ids) => [
      { orderItemId: ids.candle, quantity: 3, condition: "OPENED" },
      { orderItemId: ids.diffuser, quantity: 1, condition: "UNOPENED" },
    ]);
    const proposal = await refundProposal(db, s.admin, { returnId: s.returnId });
    // 24.00 + 1.98 + 0.50 and 24.00 + 1.98.
    expect(proposal.lines.map((l) => l.proposedCents)).toEqual([2648, 2598]);
  });

  it("takes off what the store has refunded and what Woolrus has queued on the order", async () => {
    const s = await setup();
    await s.refundByHand("10.00");
    expect((await refundProposal(db, s.admin, { returnId: s.returnId })).refundableCents).toBe(
      4846,
    );
  });

  it("refuses a return that isn't inspected", async () => {
    const s = await setup();
    await db.returnRequest.update({ where: { id: s.returnId }, data: { status: "RECEIVED" } });
    await expect(refundProposal(db, s.admin, { returnId: s.returnId })).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });

  it("needs the order's amounts from WooCommerce", async () => {
    const s = await setup();
    await db.order.update({ where: { id: s.orderId }, data: { rawPayload: {} } });
    await expect(refundProposal(db, s.admin, { returnId: s.returnId })).rejects.toMatchObject({
      messageKey: "errors.returns.storeOrderMissing",
    });
  });

  it("counts Woolrus's own refunds once: until the synced order shows them, and not after", async () => {
    const s = await setup();
    await refund(s);
    await runJobs(s);
    const other = await db.returnRequest.create({
      data: { orderId: s.orderId, rmaNumber: "R10234-2", status: "INSPECTED", reason: "x" },
    });
    const left = async () =>
      (await refundProposal(db, s.admin, { returnId: other.id })).refundableCents;
    expect(await left()).toBe(5846 - 2648);
    const synced = await s.store.getOrder(s.woo.id);
    await db.order.update({ where: { id: s.orderId }, data: { rawPayload: synced?.raw as never } });
    expect(await left()).toBe(5846 - 2648);
  });
});

describe("refundReturn", () => {
  it("commits a PENDING row per call, each with its job, before anything reaches the store", async () => {
    const s = await setup();
    const view = await refund(s, { lines: linesOf(s, { damaged: 800 }), shippingCents: 500 });

    expect(view.status).toBe("INSPECTED");
    const committed = await rows(s.returnId);
    expect(
      committed.map((r) => [r.seq, r.restockItems, r.amountCents, r.shippingCents, r.status]),
    ).toEqual([
      [1, true, 1765, 0, "PENDING"],
      [2, false, 1300, 500, "PENDING"],
    ]);
    expect(committed[0]?.lines).toEqual([
      {
        wooLineItemId: s.woo.lineItems[0]?.id,
        quantity: 2,
        refundCents: 1600,
        taxes: [
          { id: 1, cents: 132 },
          { id: 2, cents: 33 },
        ],
      },
    ]);
    expect(committed[1]?.lines).toEqual([
      {
        wooLineItemId: s.woo.lineItems[0]?.id,
        quantity: 1,
        refundCents: 725,
        taxes: [
          { id: 1, cents: 60 },
          { id: 2, cents: 15 },
        ],
      },
      { wooLineItemId: expect.any(Number), quantity: 0, refundCents: 500, taxes: [] },
    ]);
    expect(committed.every((r) => r.reason === "Customer returned the wrong scent")).toBe(true);
    expect((await queued()).sort()).toEqual(committed.map((r) => r.id).sort());
    expect(s.store.refundsOf(s.woo.id)).toEqual([]);
    expect(view.refunds.map((r) => r.status)).toEqual(["PENDING", "PENDING"]);
  });

  it("makes the refunds with api_refund and the marker, raises stock for restock lines only, and closes", async () => {
    const s = await setup();
    await refund(s, { lines: linesOf(s, { damaged: 800 }), shippingCents: 500 });

    const results = await runJobs(s);
    expect(results.map((r) => r.outcome)).toEqual(["succeeded", "succeeded"]);
    const made = s.store.refundsOf(s.woo.id);
    expect(made.map((r) => [r.amount, r.restock_items, r.refunded_payment, r.reason])).toEqual([
      ["17.65", true, true, "Customer returned the wrong scent [Woolrus R10234-1/1]"],
      ["13.00", false, true, "Customer returned the wrong scent [Woolrus R10234-1/2]"],
    ]);
    expect(made[0]?.line_items).toEqual([
      {
        id: s.woo.lineItems[0]?.id,
        quantity: 2,
        refund_total: "16.00",
        refund_tax: [
          { id: 1, refund_total: "1.32" },
          { id: 2, refund_total: "0.33" },
        ],
      },
    ]);
    expect(s.store.stockOf(s.candle.id)).toBe(12);
    expect(s.store.stockOf(s.diffuser.id)).toBe(5);

    const done = await rows(s.returnId);
    expect(done.map((r) => [r.status, r.wooRefundId])).toEqual(
      made.map((r) => ["SUCCEEDED", r.id]),
    );
    const ret = await db.returnRequest.findUniqueOrThrow({
      where: { id: s.returnId },
      include: { items: true },
    });
    expect(ret.status).toBe("CLOSED");
    expect(ret.closedAt).not.toBeNull();
    expect(ret.items.map((i) => [i.condition, i.restockedAt !== null]).sort()).toEqual([
      ["DAMAGED", false],
      ["NOT_RECEIVED", false],
      ["UNOPENED", true],
    ]);
    const audits = await db.auditEvent.findMany({
      where: { entityId: s.returnId, action: { startsWith: "return.refund" } },
      orderBy: { at: "asc" },
    });
    expect(audits.map((a) => [a.action, a.actorId === null])).toEqual([
      ["return.refund", false],
      ["return.refunded", true],
    ]);
  });

  it("stays open until the second call succeeds", async () => {
    const s = await setup();
    await refund(s);
    const [first] = await rows(s.returnId);
    expect(await makeReturnRefund(db, s.store, { refundId: first?.id as string })).toMatchObject({
      outcome: "succeeded",
      closed: false,
    });
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.returnId } })).status).toBe(
      "INSPECTED",
    );
  });

  it("makes one call with restock when every line restocks, from an Unannounced return", async () => {
    const s = await setup(
      (ids) => [
        { orderItemId: ids.candle, quantity: 3, condition: "UNOPENED" },
        { orderItemId: ids.diffuser, quantity: 1, condition: "UNOPENED" },
      ],
      { status: "UNANNOUNCED" },
    );
    const view = await refundReturn(db, s.admin, {
      returnId: s.returnId,
      lines: [
        { returnItemId: s.byRow("Candle", "UNOPENED"), amountCents: 2648 },
        { returnItemId: s.byRow("Diffuser", "UNOPENED"), amountCents: 2598 },
      ],
      reason: "Unopened",
      idempotencyKey: key(),
    });
    expect(view.refunds.map((r) => [r.seq, r.restockItems, r.amountCents])).toEqual([
      [1, true, 5246],
    ]);
    await runJobs(s);
    expect(s.store.stockOf(s.candle.id)).toBe(13);
    expect(s.store.stockOf(s.diffuser.id)).toBe(6);
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.returnId } })).status).toBe(
      "CLOSED",
    );
  });

  it("refuses a line above its proposal, shipping above what was paid, and a total above what's left", async () => {
    const s = await setup();
    const over = { messageKey: "errors.returns.overRefund" };
    await expect(refund(s, { lines: linesOf(s, { damaged: 884 }) })).rejects.toMatchObject(over);
    await expect(refund(s, { lines: linesOf(s, { notReceived: 1 }) })).rejects.toMatchObject(over);
    await expect(refund(s, { shippingCents: 501 })).rejects.toMatchObject(over);
    await s.refundByHand("56.00");
    await expect(refund(s)).rejects.toMatchObject({ ...over, params: { max: "2.46 USD" } });
    expect(await rows(s.returnId)).toEqual([]);
  });

  it("counts refunds queued for another return of the order against what's left", async () => {
    const s = await setup();
    await refund(s); // 26.48 queued
    await s.refundByHand("30.00"); // 28.46 left in the store
    const other = await db.returnRequest.create({
      data: {
        orderId: s.orderId,
        rmaNumber: "R10234-2",
        status: "INSPECTED",
        reason: "x",
      },
    });
    const proposal = await refundProposal(db, s.admin, { returnId: other.id });
    expect(proposal.refundableCents).toBe(198);
  });

  it("wants every line of the return once", async () => {
    const s = await setup();
    const [a, b] = linesOf(s) as [Line, Line, Line];
    await expect(refund(s, { lines: [a, b] })).rejects.toMatchObject({
      messageKey: "errors.returns.refundLines",
    });
    await expect(refund(s, { lines: [a, a, b] })).rejects.toMatchObject({
      messageKey: "errors.returns.refundLines",
    });
  });

  it("refuses a refund with nothing to refund or restock", async () => {
    const s = await setup((ids) => [
      { orderItemId: ids.candle, quantity: 3, condition: "DAMAGED" },
      { orderItemId: ids.diffuser, quantity: 1, condition: "NOT_RECEIVED" },
    ]);
    await expect(
      refund(s, {
        lines: [
          { returnItemId: s.byRow("Candle", "DAMAGED"), amountCents: 0 },
          { returnItemId: s.byRow("Diffuser", "NOT_RECEIVED"), amountCents: 0 },
        ],
      }),
    ).rejects.toMatchObject({ messageKey: "errors.returns.nothingToRefund" });
  });

  it("refuses a second refund of the same return", async () => {
    const s = await setup();
    await refund(s);
    await expect(refund(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
  });

  it("refuses a return that isn't inspected", async () => {
    const s = await setup();
    await db.returnRequest.update({ where: { id: s.returnId }, data: { status: "RECEIVED" } });
    await expect(refund(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });

  it("replays the same request without queuing twice", async () => {
    const s = await setup();
    const idempotencyKey = key();
    await refund(s, { idempotencyKey });
    await refund(s, { idempotencyKey });
    expect(await rows(s.returnId)).toHaveLength(2);
    expect(await queued()).toHaveLength(2);
  });
});

describe("the return.refund job", () => {
  it("takes the refund a lost response made instead of refunding twice", async () => {
    const s = await setup();
    await refund(s);
    const [first] = await rows(s.returnId);
    s.store.loseNextRefundResponse(new StoreError("unreachable", "timeout"));
    await expect(
      makeReturnRefund(db, s.store, { refundId: first?.id as string }),
    ).rejects.toMatchObject({
      kind: "unreachable",
    });
    expect(await rows(s.returnId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "PENDING",
          error: "errors.sync.unreachable",
          attempts: 1,
        }),
      ]),
    );

    const again = await makeReturnRefund(db, s.store, { refundId: first?.id as string });
    expect(s.store.refundsOf(s.woo.id)).toHaveLength(1);
    expect(again).toEqual({
      outcome: "succeeded",
      wooRefundId: s.store.refundsOf(s.woo.id)[0]?.id,
      closed: false,
    });
  });

  it("ends a declined refund FAILED with its key, and skips a row that isn't PENDING", async () => {
    const s = await setup();
    await refund(s);
    const [first] = await rows(s.returnId);
    s.store.failNext("createRefund", new StoreError("rejected", "declined", 500));
    expect(await makeReturnRefund(db, s.store, { refundId: first?.id as string })).toEqual({
      outcome: "failed",
      messageKey: "errors.returns.refundDeclined",
    });
    expect(
      await db.returnRefund.findUniqueOrThrow({ where: { id: first?.id as string } }),
    ).toMatchObject({
      status: "FAILED",
      error: "errors.returns.refundDeclined",
    });
    expect(await makeReturnRefund(db, s.store, { refundId: first?.id as string })).toEqual({
      outcome: "skipped",
    });
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.returnId } })).status).toBe(
      "INSPECTED",
    );
  });

  it("gives up on the last attempt when the store stays down", async () => {
    const s = await setup();
    await refund(s);
    const [first] = await rows(s.returnId);
    s.store.failNext("listRefunds", new StoreError("unreachable", "down"));
    expect(
      await makeReturnRefund(
        db,
        s.store,
        { refundId: first?.id as string },
        { finalAttempt: true },
      ),
    ).toEqual({ outcome: "failed", messageKey: "errors.sync.unreachable" });
  });
});

describe("permissions", () => {
  it.each(["PACKER", "PICKER", "QA", "SHIPPER"] as const)(
    "refuses refundProposal and refund to %s",
    async (role) => {
      const s = await setup();
      const actor = await createActor(db, [role]);
      await expect(refundProposal(db, actor, { returnId: s.returnId })).rejects.toMatchObject({
        messageKey: "errors.forbidden",
      });
      await expect(refund(s, {}, actor)).rejects.toMatchObject({ messageKey: "errors.forbidden" });
    },
  );

  it("lets an admin do both", async () => {
    const s = await setup();
    await expect(refundProposal(db, s.admin, { returnId: s.returnId })).resolves.toBeTruthy();
    await expect(refund(s)).resolves.toMatchObject({ id: s.returnId });
  });
});
