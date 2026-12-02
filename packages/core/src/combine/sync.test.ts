import type { Db, Order, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { UserActor } from "../permissions";
import type { ExternalChangeSummary } from "../sync/apply";
import { syncOrders } from "../sync/orders";
import { applyExternalChange, dismissExternalChange } from "../sync/review";
import { resume } from "../workflow/service";

// SPEC-combined-orders "Store changes" (#265, SC 13): a WooCommerce cancellation or edit on one
// member never moves that order on its own; the whole combined order goes on hold for an Admin.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let store: FakeStoreAdapter;
let admin: UserActor;
beforeEach(async () => {
  await resetDb(db);
  store = new FakeStoreAdapter();
  admin = await createActor(db, ["ADMIN"]);
});

async function poll() {
  const result = await syncOrders(db, store, { type: "ORDERS_POLL", now: store.now() });
  if (result.status === "alreadyRunning") throw new Error("unexpected alreadyRunning");
  expect(result.failed).toBe(0);
}

const newStreet = {
  first_name: "Test",
  last_name: "Customer",
  company: "",
  address_1: "9 New Rd",
  address_2: "",
  city: "Austin",
  state: "TX",
  postcode: "78702",
  country: "US",
  phone: "",
};

const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const group = (id: string) => db.orderGroup.findUniqueOrThrow({ where: { id } });
const summaryOf = (order: Order) => order.externalChangeSummary as ExternalChangeSummary | null;

/** Two imported, untouched orders combined, as `combineOrders` leaves them; `floor` moves both. */
async function combinedPair(floor: Prisma.OrderUncheckedUpdateManyInput = {}) {
  const wooLead = store.addOrder({ lines: [{ id: 1 }] });
  const wooMember = store.addOrder({ lines: [{ id: 2 }] });
  await poll();
  const lead = await db.order.findUniqueOrThrow({ where: { wooOrderId: wooLead.id } });
  const member = await db.order.findUniqueOrThrow({ where: { wooOrderId: wooMember.id } });
  const { id: groupId } = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.userId },
  });
  await db.order.updateMany({
    where: { id: { in: [lead.id, member.id] } },
    data: { groupId, ...floor },
  });
  return { groupId, lead, member, wooMember };
}

describe("a store cancellation on a member", () => {
  it("holds the whole group, even when the member is untouched, and never cancels", async () => {
    const { groupId, lead, member, wooMember } = await combinedPair();
    store.cancelOrder(wooMember.id);

    await poll();

    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({
        status: "ON_HOLD",
        heldFromStatus: "PENDING",
        holdReason: "sync.reason.cancelledInStore",
        groupId,
      });
      expect(
        await db.orderStageEvent.findMany({ where: { orderId: id, toStatus: "ON_HOLD" } }),
      ).toMatchObject([{ fromStatus: "PENDING", actorId: null }]);
    }
    const flagged = await row(member.id);
    expect(summaryOf(flagged)?.diff.status).toEqual({ from: "processing", to: "cancelled" });
    expect((await row(lead.id)).externalChangeDetectedAt).toBeNull();
    expect((await group(groupId)).version).toBeGreaterThan(1);
  });

  it("holds a group in progress from the stage it was in", async () => {
    const { lead, member, wooMember } = await combinedPair({ status: "PICKING" });
    store.refundOrder(wooMember.id);

    await poll();

    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "ON_HOLD", heldFromStatus: "PICKING" });
    }
  });

  it("leaves a group already on hold as it is, flagged", async () => {
    const { lead, member, wooMember } = await combinedPair({
      status: "ON_HOLD",
      heldFromStatus: "PACKING",
      holdReason: "Waiting on stock",
    });
    store.cancelOrder(wooMember.id);

    await poll();

    expect(await row(lead.id)).toMatchObject({ status: "ON_HOLD", holdReason: "Waiting on stock" });
    expect((await row(member.id)).externalChangeDetectedAt).not.toBeNull();
  });
});

describe("a store edit on a member", () => {
  it("holds the group with the change reason and flags the member, never applying it", async () => {
    const { groupId, lead, member, wooMember } = await combinedPair();
    store.editOrder(wooMember.id, { shipping: newStreet });

    await poll();

    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({
        status: "ON_HOLD",
        heldFromStatus: "PENDING",
        holdReason: "sync.reason.changedInStore",
      });
    }
    const flagged = await row(member.id);
    expect(flagged.shippingAddress).not.toMatchObject({ address1: "9 New Rd" });
    expect(summaryOf(flagged)?.diff.shippingAddress).toBeDefined();
    expect((await group(groupId)).version).toBeGreaterThan(1);
  });

  it("Apply refuses a new address that no longer matches the lead's: split first", async () => {
    const { groupId, member, wooMember } = await combinedPair({ status: "PICKING" });
    store.editOrder(wooMember.id, { shipping: newStreet });
    await poll();
    const flagged = await row(member.id);
    const before = (await group(groupId)).version;

    await expect(
      applyExternalChange(db, admin, { orderId: member.id, expectedVersion: flagged.version }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.combine.addressMismatch" });

    const after = await row(member.id);
    expect(after.externalChangeDetectedAt).not.toBeNull();
    expect(after.shippingAddress).not.toMatchObject({ address1: "9 New Rd" });
    expect((await group(groupId)).version).toBe(before);
  });

  it("Apply takes an address change that keeps the same key", async () => {
    const { groupId, member, wooMember } = await combinedPair({ status: "PICKING" });
    const sameKey = { ...newStreet, address_1: "1 MAIN ST.", postcode: "78701" };
    store.editOrder(wooMember.id, { shipping: sameKey });
    await poll();
    const flagged = await row(member.id);

    const applied = await applyExternalChange(db, admin, {
      orderId: member.id,
      expectedVersion: flagged.version,
    });

    expect(applied).toMatchObject({ externalChangeDetectedAt: null, groupId });
    expect(applied.shippingAddress).toMatchObject({ address1: "1 MAIN ST." });
  });

  it("Apply then resume: a change that isn't an address goes in and the group resumes as one", async () => {
    const { groupId, lead, member, wooMember } = await combinedPair({ status: "PICKING" });
    store.editOrder(wooMember.id, { customer_note: "Leave at the back door" });
    await poll();

    const flagged = await row(member.id);
    expect(flagged.externalChangeDetectedAt).not.toBeNull();
    const applied = await applyExternalChange(db, admin, {
      orderId: member.id,
      expectedVersion: flagged.version,
    });
    expect(applied).toMatchObject({
      externalChangeDetectedAt: null,
      groupId,
      customerNote: "Leave at the back door",
    });

    const held = await row(lead.id);
    await resume(db, admin, { orderId: lead.id, expectedVersion: held.version });
    for (const id of [lead.id, member.id]) {
      expect(await row(id)).toMatchObject({ status: "PICKING", holdReason: null });
    }
  });

  it("Dismiss clears the member's flag and bumps the group", async () => {
    const { groupId, member, wooMember } = await combinedPair();
    store.editOrder(wooMember.id, { shipping: newStreet });
    await poll();
    const flagged = await row(member.id);
    const before = (await group(groupId)).version;

    const dismissed = await dismissExternalChange(db, admin, {
      orderId: member.id,
      expectedVersion: flagged.version,
      reason: "Customer called",
    });

    expect(dismissed.externalChangeDetectedAt).toBeNull();
    expect((await group(groupId)).version).toBeGreaterThan(before);
    expect(dismissed.status).toBe("ON_HOLD");
  });
});

describe("an order that isn't combined", () => {
  it("still follows the store when untouched: cancelled, or edited in place", async () => {
    const cancelled = store.addOrder();
    const edited = store.addOrder();
    await poll();
    store.cancelOrder(cancelled.id);
    store.editOrder(edited.id, { shipping: newStreet });

    await poll();

    expect(await db.order.findUniqueOrThrow({ where: { wooOrderId: cancelled.id } })).toMatchObject(
      { status: "CANCELLED", externalChangeDetectedAt: null },
    );
    const after = await db.order.findUniqueOrThrow({ where: { wooOrderId: edited.id } });
    expect(after).toMatchObject({ status: "PENDING", externalChangeDetectedAt: null });
    expect(after.shippingAddress).toMatchObject({ address1: "9 New Rd" });
  });
});
