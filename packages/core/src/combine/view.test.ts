import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import { combineOrders } from "./combine";
import { getCombinedOrder } from "./view";

// SPEC-shipment-plans "Combined orders": the shared packages read their labels through
// `shipping_label_packages`, so a multi-box label shows on each box it covers.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const address = {
  name: "Ana Pérez",
  address1: "123 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

describe("getCombinedOrder", () => {
  it("shows each box's live label and its own tracking number, else its latest label", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const lead = await createOrder(db, {
      status: "PENDING",
      shippingAddress: address,
      orderedAt: minutesAgo(60),
      packages: [{}, {}, {}],
    });
    const member = await createOrder(db, {
      status: "PENDING",
      shippingAddress: address,
      orderedAt: minutesAgo(10),
    });
    const group = await combineOrders(db, admin, {
      orders: [lead.order, member.order].map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    const [one, two, three] = lead.packages.map((p) => p.id);
    if (!one || !two || !three) throw new Error("fixture");
    await createLinkedLabel(db, {
      orderId: lead.order.id,
      packageIds: [one, two],
      status: "VOIDED",
      trackingNumbers: ["OLD1", "OLD2"],
    });
    await createLinkedLabel(db, {
      orderId: lead.order.id,
      packageIds: [two, one],
      trackingNumbers: ["NEW2", "NEW1"],
    });
    await createLinkedLabel(db, {
      orderId: lead.order.id,
      packageIds: [three],
      status: "VOIDED",
      trackingNumbers: ["OLD3"],
    });

    const view = await getCombinedOrder(db, admin, { groupId: group.id }, { history: false });
    expect(view.packages.map((p) => [p.number, p.label?.status, p.label?.trackingNumber])).toEqual([
      [1, "ACTIVE", "NEW1"],
      [2, "ACTIVE", "NEW2"],
      [3, "VOIDED", "OLD3"],
    ]);
  });
});
