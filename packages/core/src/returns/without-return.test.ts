import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { demoService, enableShipStation } from "../../test/qa-fixtures";
import { FakeBridgeSourceProvider, FakeShipStationProvider } from "../adapters/shipping/fake";
import { createMemoryStorage } from "../adapters/storage/memory";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { Actor } from "../permissions";
import { writeOffLabel } from "../shipping/labels";
import { rejectReturn } from "./cancel";
import { buyReturnLabel, returnRates } from "./labels";
import { receiveReturn } from "./receive";
import { makeReturnRefund } from "./refund";
import { startReturn, updateReturn } from "./service";
import { refundWithoutReturn, refundWithoutReturnProposal } from "./without-return";

// SPEC-returns #375: refund without return.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'return.refund'`);
});

const key = () => crypto.randomUUID();

const warehouse = (address2?: string) => ({
  name: "Warehouse",
  phone: "5125550100",
  address1: "1 Dock Rd",
  ...(address2 && { address2 }),
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
});

/**
 * A Completed order 10234 in the fake store and in Woolrus: 2 candles at 8.00 (1.32 tax on the
 * line), 1 diffuser at 24.00 (1.98 tax), 5.00 shipping. Its prepaid return R10234-1 asks for 1
 * candle and the diffuser and, unless `label` is false, has an ACTIVE return label (`address2`
 * `VOID-REJECT-1` makes the fake provider refuse its void).
 */
async function setup({ label = true, address2 }: { label?: boolean; address2?: string } = {}) {
  await enableShipStation(db);
  await demoService(db);
  await db.settings.update({ where: { id: 1 }, data: { shipFromAddress: warehouse(address2) } });
  const store = new FakeStoreAdapter();
  const candle = store.addProduct({ name: "Candle", price: "8.00", stock_quantity: 10 });
  const diffuser = store.addProduct({ name: "Diffuser", price: "24.00", stock_quantity: 5 });
  const woo = store.addOrder({
    status: "completed",
    total: "48.30",
    lines: [
      {
        product: candle.id,
        quantity: 2,
        total_tax: "1.32",
        taxes: [{ id: 1, total: "1.32", subtotal: "1.32" }],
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
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    lines: [
      { quantity: 2, name: "Candle" },
      { quantity: 1, name: "Diffuser" },
    ],
    packages: [
      {
        items: [
          { line: 0, quantity: 2 },
          { line: 1, quantity: 1 },
        ],
        weightOz: 30,
      },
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
  let view = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [
      { orderItemId: candleItem, quantity: 1 },
      { orderItemId: diffuserItem, quantity: 1 },
    ],
    reason: "Broken on arrival",
    prepaidLabel: true,
    prepaidReason: "Our error",
    idempotencyKey: key(),
  });
  const shipstation = new FakeShipStationProvider();
  const providers = [shipstation, new FakeBridgeSourceProvider()];
  if (label) {
    const boxId = built.packages[0]?.boxId as string;
    const [rate] = (
      await returnRates(db, admin, { returnId: view.id, boxId, weightOz: 30 }, { providers })
    ).rates;
    view = await buyReturnLabel(
      db,
      admin,
      { returnId: view.id, rateId: rate?.id as string, idempotencyKey: key() },
      { providers, storage: createMemoryStorage() },
    );
  }
  const lineOf = (name: string) => view.lines.find((l) => l.name === name)?.id as string;
  return { store, admin, woo, candle, diffuser, view, providers, shipstation, lineOf, ...built };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The candle's full price is 8.00 + 0.66 tax; the diffuser's 24.00 + 1.98. */
const fullLines = (s: Setup, cents: { candle?: number; diffuser?: number } = {}) => [
  { returnItemId: s.lineOf("Candle"), amountCents: cents.candle ?? 866 },
  { returnItemId: s.lineOf("Diffuser"), amountCents: cents.diffuser ?? 2598 },
];

const refund = (
  s: Setup,
  input: Partial<Parameters<typeof refundWithoutReturn>[2]> = {},
  actor: Actor = s.admin,
) =>
  refundWithoutReturn(
    db,
    actor,
    {
      returnId: s.view.id,
      lines: fullLines(s),
      shippingCents: 0,
      reason: "Not worth return shipping",
      idempotencyKey: key(),
      ...input,
    },
    { providers: s.providers },
  );

const rows = (returnId: string) =>
  db.returnRefund.findMany({ where: { returnId }, orderBy: { seq: "asc" } });

describe("refundWithoutReturnProposal", () => {
  it("proposes every line's full price paid with tax, nothing restocked, shipping 0", async () => {
    const s = await setup();
    const proposal = await refundWithoutReturnProposal(db, s.admin, { returnId: s.view.id });
    expect(proposal).toMatchObject({
      currency: "USD",
      shippingMaxCents: 500,
      refundableCents: 4830,
    });
    expect(
      proposal.lines.map((l) => [l.name, l.quantity, l.condition, l.restock, l.proposedCents]),
    ).toEqual([
      ["Candle", 1, "NOT_RECEIVED", false, 866],
      ["Diffuser", 1, "NOT_RECEIVED", false, 2598],
    ]);
  });

  it("refuses a return whose parcel has come", async () => {
    const s = await setup({ label: false });
    await db.returnRequest.update({ where: { id: s.view.id }, data: { status: "INSPECTED" } });
    await expect(
      refundWithoutReturnProposal(db, s.admin, { returnId: s.view.id }),
    ).rejects.toMatchObject({ messageKey: "errors.returns.illegalTransition" });
  });
});

describe("refundWithoutReturn", () => {
  it("voids the live label, marks every line Not received, and queues one call without restock", async () => {
    const s = await setup();
    const view = await refund(s, { lines: fullLines(s, { candle: 500 }), shippingCents: 200 });

    expect(view.status).toBe("LABEL_SENT");
    expect(view.labels).toMatchObject([{ status: "VOIDED" }]);
    expect(s.shipstation.requests.filter((r) => r.operation === "voidLabel")).toHaveLength(1);
    expect(view.lines.map((l) => [l.name, l.condition, l.restock])).toEqual([
      ["Candle", "NOT_RECEIVED", false],
      ["Diffuser", "NOT_RECEIVED", false],
    ]);
    const committed = await rows(s.view.id);
    expect(
      committed.map((r) => [r.seq, r.restockItems, r.amountCents, r.shippingCents, r.status]),
    ).toEqual([[1, false, 500 + 2598 + 200, 200, "PENDING"]]);
    expect(committed[0]?.reason).toBe("Not worth return shipping");
    expect(s.store.refundsOf(s.woo.id)).toEqual([]);
  });

  it("refunds through WooCommerce without restocking anything, and closes", async () => {
    const s = await setup();
    await refund(s);
    const [row] = await rows(s.view.id);
    const result = await makeReturnRefund(db, s.store, { refundId: row?.id as string });
    expect(result).toMatchObject({ outcome: "succeeded", closed: true });

    const made = s.store.refundsOf(s.woo.id);
    expect(made.map((r) => [r.amount, r.restock_items, r.refunded_payment, r.reason])).toEqual([
      ["34.64", false, true, "Not worth return shipping [Woolrus R10234-1/1]"],
    ]);
    expect(s.store.stockOf(s.candle.id)).toBe(10);
    expect(s.store.stockOf(s.diffuser.id)).toBe(5);
    const ret = await db.returnRequest.findUniqueOrThrow({
      where: { id: s.view.id },
      include: { items: true },
    });
    expect(ret.status).toBe("CLOSED");
    expect(ret.closedAt).not.toBeNull();
    expect(ret.items.every((i) => i.restockedAt === null && !i.restock)).toBe(true);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { action: "return.refund" } });
    expect(audit.after).toMatchObject({ withoutReturn: true, amountCents: 3464 });
  });

  it("works from APPROVED with no label", async () => {
    const s = await setup({ label: false });
    const view = await refund(s);
    expect(view.status).toBe("APPROVED");
    expect(s.shipstation.requests.some((r) => r.operation === "voidLabel")).toBe(false);
    expect((await rows(s.view.id)).map((r) => r.amountCents)).toEqual([3464]);
  });

  it("stops when the provider refuses the void: nothing marked, nothing queued", async () => {
    const s = await setup({ address2: "VOID-REJECT-1" });
    await expect(refund(s)).rejects.toMatchObject({ messageKey: "errors.returns.voidRefused" });
    expect(await rows(s.view.id)).toEqual([]);
    const items = await db.returnItem.findMany({ where: { returnId: s.view.id } });
    expect(items.every((i) => i.condition === null)).toBe(true);

    // Written off after checking with the carrier, the refund goes through.
    await writeOffLabel(db, s.admin, { labelId: s.view.labels[0]?.id as string, reason: "Bills" });
    await expect(refund(s)).resolves.toMatchObject({ refunds: [{ status: "PENDING" }] });
  });

  it("refuses an amount above the full price, and shipping above what was paid", async () => {
    const s = await setup({ label: false });
    await expect(refund(s, { lines: fullLines(s, { candle: 867 }) })).rejects.toMatchObject({
      messageKey: "errors.returns.overRefund",
    });
    await expect(refund(s, { shippingCents: 501 })).rejects.toMatchObject({
      messageKey: "errors.returns.overRefund",
    });
    expect(await rows(s.view.id)).toEqual([]);
  });

  it("refuses a return whose parcel came, and a second refund", async () => {
    const s = await setup({ label: false });
    await refund(s);
    await expect(refund(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
    await db.returnRequest.update({ where: { id: s.view.id }, data: { status: "RECEIVED" } });
    await expect(refund(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });

  it("can't then be received, edited or given a new label while its refund is under way", async () => {
    const s = await setup();
    await refund(s);
    const [candleItem] = s.items;
    await expect(
      receiveReturn(db, s.admin, {
        returnId: s.view.id,
        lines: [{ orderItemId: candleItem?.id as string, quantity: 1, condition: "UNOPENED" }],
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
    await expect(
      updateReturn(db, s.admin, {
        returnId: s.view.id,
        lines: [{ orderItemId: candleItem?.id as string, quantity: 1 }],
        reason: "Changed",
        prepaidLabel: true,
        prepaidReason: "Our error",
      }),
    ).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
    await expect(
      returnRates(
        db,
        s.admin,
        { returnId: s.view.id, boxId: s.packages[0]?.boxId as string, weightOz: 30 },
        { providers: s.providers },
      ),
    ).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
  });

  it("replays the same request without queuing twice", async () => {
    const s = await setup();
    const idempotencyKey = key();
    const first = await refund(s, { idempotencyKey });
    const again = await refund(s, { idempotencyKey });
    expect(again.id).toBe(first.id);
    expect(await rows(s.view.id)).toHaveLength(1);
  });
});

describe("cancel after a refund without return", () => {
  const cancel = (s: Setup) =>
    rejectReturn(
      db,
      s.admin,
      { returnId: s.view.id, reason: "Customer kept it" },
      { providers: s.providers },
    );

  it("is refused while the refund is under way, before any label is voided", async () => {
    const s = await setup({ label: false });
    await refund(s);
    await expect(cancel(s)).rejects.toMatchObject({ messageKey: "errors.returns.refundStarted" });
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.view.id } })).status).toBe(
      "APPROVED",
    );
  });

  it("is refused once the refund went through", async () => {
    const s = await setup({ label: false });
    await refund(s);
    const [row] = await rows(s.view.id);
    await makeReturnRefund(db, s.store, { refundId: row?.id as string });
    await expect(cancel(s)).rejects.toMatchObject({
      messageKey: expect.stringMatching(/^errors\.returns\.(refundStarted|illegalTransition)$/),
    });
  });

  it("is allowed when the refund failed: the return is REJECTED", async () => {
    const s = await setup({ label: false });
    await refund(s);
    const [row] = await rows(s.view.id);
    s.store.failNext("createRefund", new StoreError("rejected", "declined", 500));
    await makeReturnRefund(db, s.store, { refundId: row?.id as string });
    await expect(cancel(s)).resolves.toMatchObject({ status: "REJECTED" });
  });
});

describe("permissions", () => {
  it.each(["PACKER", "PICKER", "QA", "SHIPPER"] as const)(
    "refuses the proposal and the refund to %s",
    async (role) => {
      const s = await setup();
      const actor = await createActor(db, [role]);
      await expect(
        refundWithoutReturnProposal(db, actor, { returnId: s.view.id }),
      ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
      await expect(refund(s, {}, actor)).rejects.toMatchObject({
        messageKey: "errors.forbidden",
      });
      const label = await db.shippingLabel.findFirstOrThrow({ where: { returnId: s.view.id } });
      expect(label.status).toBe("ACTIVE");
    },
  );

  it("lets an admin do both", async () => {
    const s = await setup();
    await expect(
      refundWithoutReturnProposal(db, s.admin, { returnId: s.view.id }),
    ).resolves.toBeTruthy();
    await expect(refund(s)).resolves.toMatchObject({ id: s.view.id });
  });
});
