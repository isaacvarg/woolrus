import type { Db, Order } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { setBoxTracking } from "../../test/labels";
import { enableShipStation, fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { createMemoryStorage } from "../adapters/storage/memory";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { AppError } from "../errors";
import { completeQaWithLabels } from "../qa/complete";
import { purchaseLabels } from "../qa/purchase";
import { getQaScreen } from "../qa/queries";
import { createLabelPrint, orderPrintableLabels } from "../shipping/print";
import { repackOrders } from "../shipping/repack";
import { shipOrders } from "../shipping/ship";
import { pushToWoo } from "../shipping/woo-push";
import { getCombinedOrder } from "./view";

// SPEC-combined-orders "QA, rates and labels" and "Shipping and Woo push" (#268): one label for the
// group, Ship completes every member, and each member's Woo order gets the shared tracking.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(
    `DELETE FROM pgboss.job WHERE name IN ('woo.push', 'labels.purchase')`,
  );
});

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
  return group;
}

/**
 * #1234 (lead) and #1240, combined in Ready: one package on the lead holding a line of each, with
 * a stored, printed label (tracking 9400111), and a Woo order each.
 */
async function readyPair(store = new FakeStoreAdapter(), { printCount = 1 } = {}) {
  const lead = await createOrder(db, {
    status: "READY",
    number: "1234",
    orderedAt: minutesAgo(60),
    lines: [{ name: "Tee", pickStatus: "PICKED" }],
    packages: [{ items: [{ line: 0, quantity: 1, verified: true }], label: "ACTIVE" }],
  });
  const member = await createOrder(db, {
    status: "READY",
    number: "1240",
    orderedAt: minutesAgo(10),
    lines: [{ name: "Cap", pickStatus: "PICKED" }],
  });
  const [pkg] = lead.packages;
  const [cap] = member.items;
  if (!pkg || !cap) throw new Error("fixture");
  await db.packageItem.create({
    data: {
      packageId: pkg.id,
      orderItemId: cap.id,
      quantity: 1,
      qaVerifiedQuantity: 1,
      qaVerifiedAt: new Date(),
    },
  });
  await setBoxTracking(db, pkg.id, "9400111");
  await db.shippingLabel.updateMany({
    where: { packages: { some: { packageId: pkg.id } } },
    data: { printCount, storageKey: "labels/one.pdf" },
  });
  const group = await combine([lead.order, member.order]);
  for (const o of [lead.order, member.order]) {
    await db.order.update({ where: { id: o.id }, data: { wooOrderId: store.addOrder().id } });
  }
  return { store, lead: await row(lead.order.id), member: await row(member.order.id), pkg, group };
}

const pushJobs = async () =>
  (
    await db.$queryRawUnsafe<{ data: { orderId: string } }[]>(
      `SELECT data FROM pgboss.job WHERE name = 'woo.push'`,
    )
  )
    .map((j) => j.data.orderId)
    .sort();

describe("Ship a combined order", () => {
  it("completes every member in one go and enqueues one Woo push per member", async () => {
    const { lead, member } = await readyPair();
    const shipper = await createActor(db, ["SHIPPER"]);

    const { results } = await shipOrders(db, shipper, {
      orderIds: [lead.id],
      confirmUnprinted: false,
      idempotencyKey: key(),
    });

    expect(results).toEqual([{ orderId: lead.id, orderNumber: "1234", ok: true }]);
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "COMPLETED", wooPushStatus: "PENDING" });
      expect(
        await db.orderStageEvent.count({ where: { orderId: id, toStatus: "COMPLETED" } }),
      ).toBe(1);
    }
    expect(await pushJobs()).toEqual([lead.id, member.id].sort());
  });

  it("ships the group once when the list names more than one member", async () => {
    const { lead, member } = await readyPair();
    const shipper = await createActor(db, ["SHIPPER"]);
    const { results } = await shipOrders(db, shipper, {
      orderIds: [member.id, lead.id],
      confirmUnprinted: false,
      idempotencyKey: key(),
    });
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(await db.orderStageEvent.count({ where: { toStatus: "COMPLETED" } })).toBe(2);
    expect(await pushJobs()).toEqual([lead.id, member.id].sort());
  });

  it("asks about the lead's unprinted label when a member is shipped", async () => {
    const { member } = await readyPair(undefined, { printCount: 0 });
    const shipper = await createActor(db, ["SHIPPER"]);
    const error = await shipOrders(db, shipper, {
      orderIds: [member.id],
      confirmUnprinted: false,
      idempotencyKey: key(),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      messageKey: "errors.shipping.unprintedLabels",
      params: { orderNumbers: "1234" },
    });
    expect((await row(member.id)).status).toBe("READY");
  });
});

describe("Woo push for a combined order", () => {
  async function shipped(store = new FakeStoreAdapter()) {
    const pair = await readyPair(store);
    await db.order.updateMany({
      where: { id: { in: [pair.lead.id, pair.member.id] } },
      data: { status: "COMPLETED", wooPushStatus: "PENDING" },
    });
    return pair;
  }

  it("sends every member the shared tracking and a private 'shipped together' note", async () => {
    const { store, lead, member } = await shipped();

    for (const o of [lead, member]) {
      await expect(pushToWoo(db, store, { orderId: o.id })).resolves.toEqual({
        outcome: "succeeded",
      });
    }

    const leadNotes = store.notesOf(lead.wooOrderId);
    const memberNotes = store.notesOf(member.wooOrderId);
    for (const notes of [leadNotes, memberNotes]) {
      expect(notes.find((n) => n.customer_note)?.note).toContain("Package 1: USPS 9400111");
    }
    expect(leadNotes.filter((n) => !n.customer_note).map((n) => n.note)).toEqual([
      "Shipped together with order #1240",
    ]);
    expect(memberNotes.filter((n) => !n.customer_note).map((n) => n.note)).toEqual([
      "Shipped together with order #1234",
    ]);
    expect((await store.getOrder(member.wooOrderId))?.status).toBe("completed");
  });

  it("adds the shared tracking item to every member's Woo order with tracking on", async () => {
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, wooTrackingEnabled: true },
      update: { wooTrackingEnabled: true },
    });
    const { store, lead, member } = await shipped();
    for (const o of [lead, member]) await pushToWoo(db, store, { orderId: o.id });
    for (const o of [lead, member]) {
      expect(store.trackingsOf(o.wooOrderId).map((t) => t.tracking_number)).toEqual(["9400111"]);
    }
  });

  it("fails one member's push on its own and a retry sends only what that member is missing", async () => {
    const { store, lead, member } = await shipped();
    store.failNext("completeOrder", new StoreError("unauthorized"));

    await expect(pushToWoo(db, store, { orderId: member.id })).resolves.toMatchObject({
      outcome: "failed",
    });
    await pushToWoo(db, store, { orderId: lead.id });
    expect((await row(member.id)).wooPushStatus).toBe("FAILED");
    expect((await row(lead.id)).wooPushStatus).toBe("SUCCEEDED");

    await db.order.update({ where: { id: member.id }, data: { wooPushStatus: "PENDING" } });
    const before = store.calls.length;
    await pushToWoo(db, store, { orderId: member.id });
    expect((await row(member.id)).wooPushStatus).toBe("SUCCEEDED");
    const retried = store.calls.slice(before);
    expect(retried.filter((c) => c.method === "addOrderNote")).toHaveLength(0);
    expect(retried.every((c) => c.args[0] === member.wooOrderId)).toBe(true);
    expect(store.notesOf(member.wooOrderId)).toHaveLength(2);
  });
});

describe("Labels of a combined order", () => {
  it("prints and lists the lead's labels from a member", async () => {
    const { lead, member } = await readyPair();
    const shipper = await createActor(db, ["SHIPPER"]);
    const labels = await orderPrintableLabels(db, shipper, { orderId: member.id });
    expect(labels.map((l) => l.trackingNumber)).toEqual(["9400111"]);

    const print = await createLabelPrint(db, shipper, {
      orderIds: [member.id, lead.id],
      idempotencyKey: key(),
    });
    expect(print.labelCount).toBe(1);
  });

  it("repacking a member from Ready voids the lead's label and sends the whole group to Packing", async () => {
    await enableShipStation(db);
    const { lead, member } = await readyPair();
    await db.shippingLabel.updateMany({ data: { providerLabelId: "se-label-0" } });
    const shipper = await createActor(db, ["SHIPPER"]);

    const result = await repackOrders(
      db,
      shipper,
      { orderIds: [member.id], reason: "Wrong cap", idempotencyKey: key() },
      { providers: [fakeProvider()] },
    );

    expect(result.orders).toEqual([
      { orderId: member.id, repacked: true, error: null, blocked: [] },
    ]);
    expect(await db.shippingLabel.count({ where: { status: "VOIDED" } })).toBe(1);
    for (const id of [lead.id, member.id]) expect((await row(id)).status).toBe("PACKING");
  });

  it("shows the shared packages and labels on the combined order page", async () => {
    const { group, lead } = await readyPair();
    const admin = await createActor(db, ["ADMIN"]);
    const view = await getCombinedOrder(db, admin, { groupId: group.id });
    expect(view.packages).toMatchObject([
      {
        number: 1,
        items: [
          { name: "Tee", quantity: 1, orderNumber: "1234" },
          { name: "Cap", quantity: 1, orderNumber: "1240" },
        ],
        label: { status: "ACTIVE", trackingNumber: "9400111" },
      },
    ]);
    expect(view.leadOrderId).toBe(lead.id);
  });
});

describe("QA and the label of a combined order", () => {
  /** #1234 (lead, one verified package) and #1240, whose Cap is in the lead's package, in QA. */
  async function qaPair() {
    const built = await verifiedQaOrder(db, 1);
    const lead = await db.order.update({
      where: { id: built.order.id },
      data: { number: "1234", orderedAt: minutesAgo(60) },
    });
    const member = await createOrder(db, {
      status: "QA",
      number: "1240",
      orderedAt: minutesAgo(10),
      claimedById: built.qa.userId,
      claimedAt: new Date(),
      lines: [{ name: "Cap", pickStatus: "PICKED" }],
    });
    // A member's own ship-to is not used while it is grouped (SPEC-combined-orders assumption 4).
    await db.order.update({
      where: { id: member.order.id },
      data: {
        shipTo: {
          name: "Other",
          address1: "9 Elm",
          city: "Dallas",
          state: "TX",
          postalCode: "75201",
          country: "US",
        },
      },
    });
    const [pkg] = built.packages;
    const [cap] = member.items;
    if (!pkg || !cap) throw new Error("fixture");
    await db.packageItem.create({
      data: {
        packageId: pkg.id,
        orderItemId: cap.id,
        quantity: 1,
        qaVerifiedQuantity: 1,
        qaVerifiedAt: new Date(),
      },
    });
    await combine([lead, member.order]);
    return { ...built, lead, member: member.order };
  }

  it("marks each QA row with its order", async () => {
    const { qa, lead } = await qaPair();
    const screen = await getQaScreen(db, qa, { orderId: lead.id });
    expect(screen.packages[0]?.rows.map((r) => r.orderNumber)).toEqual(["1234", "1240"]);
  });

  it("buys one label to the lead's ship-to, referenced as combined, and moves the group to Ready", async () => {
    const { qa, lead, member } = await qaPair();
    const provider = fakeProvider();
    const seen: { reference: string; city: string }[] = [];
    const buy = provider.purchaseLabel.bind(provider);
    provider.purchaseLabel = (input) => {
      seen.push({ reference: input.reference, city: input.shipment.shipTo.city });
      return buy(input);
    };

    await completeQaWithLabels(db, qa, { orderId: lead.id, expectedVersion: lead.version });
    await purchaseLabels(
      db,
      { providers: [provider], storage: createMemoryStorage() },
      { orderId: lead.id, requestedById: qa.userId ?? "" },
    );

    expect(seen).toEqual([{ reference: "1234+1", city: "Austin" }]);
    expect(await db.shippingLabel.count({ where: { status: "ACTIVE" } })).toBe(1);
    for (const id of [lead.id, member.id]) expect((await row(id)).status).toBe("READY");
  });
});
