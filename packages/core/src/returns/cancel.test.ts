import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { demoService, enableShipStation } from "../../test/qa-fixtures";
import { FakeBridgeSourceProvider, FakeShipStationProvider } from "../adapters/shipping/fake";
import { createMemoryStorage } from "../adapters/storage/memory";
import type { Actor } from "../permissions";
import { voidLabel } from "../qa/labels";
import { checkLabelAtProvider, retryVoid, writeOffLabel } from "../shipping/labels";
import { rejectReturn } from "./cancel";
import { buyReturnLabel, returnRates, voidReturnLabel } from "./labels";
import { orderReturns } from "./queries";
import { startReturn, updateReturn } from "./service";

// SPEC-returns #369: voiding a return label, and cancelling a return whose parcel never came.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const key = () => {
  keys += 1;
  return `return-cancel-key-${keys}`;
};

/** The warehouse; `address2` steers the fake provider (`VOID-REJECT-1` declines the void). */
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
 * A Completed order (10234, 2 candles in one box), a prepaid return of 1 candle, and, unless
 * `label` is false, an ACTIVE return label bought from the fake ShipStation.
 */
async function setup({ label = true, address2 }: { label?: boolean; address2?: string } = {}) {
  await enableShipStation(db);
  await demoService(db);
  await db.settings.update({ where: { id: 1 }, data: { shipFromAddress: warehouse(address2) } });
  const admin = await createActor(db, ["ADMIN"]);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    lines: [{ quantity: 2, name: "Candle" }],
    packages: [{ items: [{ line: 0, quantity: 2 }], weightOz: 20 }],
  });
  const orderItemId = built.items[0]?.id as string;
  let view = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [{ orderItemId, quantity: 1 }],
    reason: "Broken in transit",
    prepaidLabel: true,
    prepaidReason: "Our error",
    idempotencyKey: key(),
  });
  const shipstation = new FakeShipStationProvider();
  const providers = [shipstation, new FakeBridgeSourceProvider()];
  if (label) {
    const boxId = built.packages[0]?.boxId as string;
    const [rate] = (
      await returnRates(db, admin, { returnId: view.id, boxId, weightOz: 20 }, { providers })
    ).rates;
    view = await buyReturnLabel(
      db,
      admin,
      { returnId: view.id, rateId: rate?.id as string, idempotencyKey: key() },
      { providers, storage: createMemoryStorage() },
    );
  }
  return { admin, ...built, orderItemId, view, providers, shipstation };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const labelOf = (s: Setup) => s.view.labels[0]?.id as string;

const voidIt = (s: Setup, actor: Actor = s.admin) =>
  voidReturnLabel(
    db,
    actor,
    { returnId: s.view.id, labelId: labelOf(s), reason: "Customer kept it" },
    { providers: s.providers },
  );

const cancel = (s: Setup, actor: Actor = s.admin, reason = "Parcel never came") =>
  rejectReturn(db, actor, { returnId: s.view.id, reason }, { providers: s.providers });

describe("voidReturnLabel", () => {
  it("voids the label at the provider and keeps the row VOIDED", async () => {
    const s = await setup();
    const view = await voidIt(s);

    expect(s.shipstation.requests.filter((r) => r.operation === "voidLabel")).toHaveLength(1);
    expect(view.labels).toMatchObject([{ id: labelOf(s), status: "VOIDED", downloadable: false }]);
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id: labelOf(s) } });
    expect(row).toMatchObject({ voidReason: "Customer kept it", voidedAt: expect.any(Date) });
    const audit = await db.auditEvent.findMany({
      where: { entityId: labelOf(s) },
      orderBy: { at: "asc" },
    });
    expect(audit.map((a) => [a.action, a.orderId])).toEqual([
      ["label.void", s.order.id],
      ["label.voided", s.order.id],
    ]);
  });

  it("leaves a refused void VOID_REJECTED; it can be tried again or written off", async () => {
    const s = await setup({ address2: "VOID-REJECT-1" });
    expect((await voidIt(s)).labels).toMatchObject([{ status: "VOID_REJECTED" }]);
    // Tried again: still refused, still live.
    expect((await voidIt(s)).labels).toMatchObject([{ status: "VOID_REJECTED" }]);

    const step = await writeOffLabel(db, s.admin, { labelId: labelOf(s), reason: "Carrier bills" });
    expect(step).toEqual({ orderId: s.order.id, status: "WRITTEN_OFF" });
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id: labelOf(s) } });
    expect(row.status).toBe("WRITTEN_OFF");
  });

  it("is the only way to void it: the order-label actions refuse a return's label", async () => {
    const s = await setup({ address2: "VOID-REJECT-1" });
    const input = { labelId: labelOf(s), reason: "Wrong box" };
    const refused = { messageKey: "errors.shipping.labelNotVoidableHere" };
    const options = { providers: s.providers };
    await expect(voidLabel(db, s.admin, input, options)).rejects.toMatchObject(refused);
    await expect(checkLabelAtProvider(db, s.admin, input, options)).rejects.toMatchObject(refused);
    // The order is Completed, but only its own labels can be written off while active.
    await expect(writeOffLabel(db, s.admin, input)).rejects.toMatchObject({ kind: "CONFLICT" });
    await voidIt(s);
    await expect(retryVoid(db, s.admin, input, options)).rejects.toMatchObject(refused);
  });

  it("refuses a label of another return", async () => {
    const s = await setup();
    await expect(
      voidReturnLabel(
        db,
        s.admin,
        { returnId: crypto.randomUUID(), labelId: labelOf(s), reason: "x" },
        { providers: s.providers },
      ),
    ).rejects.toMatchObject({ messageKey: "errors.notFound" });
  });

  it("is allowed for return.manage only", async () => {
    const s = await setup();
    for (const roles of [["PACKER"], ["QA"], ["SHIPPER"], ["PICKER"]] as const) {
      const actor = await createActor(db, [...roles]);
      await expect(voidIt(s, actor)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id: labelOf(s) } });
    expect(row.status).toBe("ACTIVE");
    await expect(voidIt(s)).resolves.toMatchObject({ labels: [{ status: "VOIDED" }] });
  });
});

describe("rejectReturn (cancel)", () => {
  it("voids the live label first, then rejects with closedAt and the reason", async () => {
    const s = await setup();
    const view = await cancel(s);

    expect(view).toMatchObject({
      status: "REJECTED",
      closedAt: expect.any(Date),
      closedReason: "Parcel never came",
      labels: [{ status: "VOIDED" }],
    });
    const row = await db.returnRequest.findUniqueOrThrow({ where: { id: s.view.id } });
    expect(row.closedById).toBe(s.admin.userId);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { action: "return.reject" } });
    expect(audit).toMatchObject({
      entityType: "ReturnRequest",
      entityId: s.view.id,
      orderId: s.order.id,
      before: { status: "LABEL_SENT" },
      after: { rmaNumber: "R10234-1", status: "REJECTED", reason: "Parcel never came" },
    });
  });

  it("stops when the provider refuses the void", async () => {
    const s = await setup({ address2: "VOID-REJECT-1" });
    await expect(cancel(s)).rejects.toMatchObject({ messageKey: "errors.returns.voidRefused" });
    const row = await db.returnRequest.findUniqueOrThrow({
      where: { id: s.view.id },
      include: { labels: true },
    });
    expect(row).toMatchObject({ status: "LABEL_SENT", closedAt: null });
    expect(row.labels).toMatchObject([{ status: "VOID_REJECTED" }]);

    // Written off after checking with the carrier, the cancel goes through.
    await writeOffLabel(db, s.admin, { labelId: labelOf(s), reason: "Carrier bills" });
    await expect(cancel(s)).resolves.toMatchObject({ status: "REJECTED" });
  });

  it("cancels an APPROVED return without a label", async () => {
    const s = await setup({ label: false });
    await expect(cancel(s)).resolves.toMatchObject({ status: "REJECTED", labels: [] });
    expect(s.shipstation.requests.some((r) => r.operation === "voidLabel")).toBe(false);
  });

  it("gives the units back: they are returnable again", async () => {
    const s = await setup({ label: false });
    const before = await orderReturns(db, s.admin, { orderId: s.order.id });
    expect(before.lines).toMatchObject([{ returnedQuantity: 1, returnableQuantity: 1 }]);
    await cancel(s);
    const after = await orderReturns(db, s.admin, { orderId: s.order.id });
    expect(after.lines).toMatchObject([{ returnedQuantity: 0, returnableQuantity: 2 }]);
    await expect(
      startReturn(db, s.admin, {
        orderId: s.order.id,
        lines: [{ orderItemId: s.orderItemId, quantity: 2 }],
        reason: "Changed mind",
        idempotencyKey: key(),
      }),
    ).resolves.toMatchObject({ rmaNumber: "R10234-2" });
  });

  it("refuses a return already closed, and a blank reason", async () => {
    const s = await setup({ label: false });
    await expect(cancel(s, s.admin, "   ")).rejects.toMatchObject({
      messageKey: "errors.validation",
    });
    await cancel(s);
    await expect(cancel(s)).rejects.toMatchObject({
      messageKey: "errors.returns.illegalTransition",
    });
  });

  it("refuses while the label is still being bought", async () => {
    const s = await setup();
    await db.shippingLabel.update({ where: { id: labelOf(s) }, data: { status: "PURCHASING" } });
    await expect(cancel(s)).rejects.toMatchObject({
      messageKey: "errors.returns.labelInProgress",
    });
  });

  it("is allowed for return.manage only", async () => {
    const s = await setup({ label: false });
    for (const roles of [["PACKER"], ["QA"], ["SHIPPER"], ["PICKER"]] as const) {
      const actor = await createActor(db, [...roles]);
      await expect(cancel(s, actor)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    await expect(cancel(s)).resolves.toMatchObject({ status: "REJECTED" });
  });
});

describe("updateReturn with a live label", () => {
  const untick = (s: Setup) =>
    updateReturn(db, s.admin, {
      returnId: s.view.id,
      lines: [{ orderItemId: s.orderItemId, quantity: 1 }],
      reason: "Broken in transit",
      prepaidLabel: false,
    });

  it("refuses to untick We pay return shipping until the label is voided", async () => {
    const s = await setup();
    await expect(untick(s)).rejects.toMatchObject({
      messageKey: "errors.returns.voidLabelFirst",
    });
    await voidIt(s);
    await expect(untick(s)).resolves.toMatchObject({ prepaidLabel: false });
  });
});
