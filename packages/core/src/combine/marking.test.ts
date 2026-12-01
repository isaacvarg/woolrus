import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { getOrder, listOrders } from "../workflow/queries";
import { combineOrders } from "./combine";
import { getCombinedOrder } from "./queries";

// SPEC-combined-orders "Queues and lists" and "UI" (#262): a combined order is marked on the order
// page and in All Orders, and has a page of its own.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

/** #1234 (lead, two lines) and #1240 combined, and #1300 on its own. */
async function combined() {
  const admin = await createActor(db, ["ADMIN"]);
  const lead = await createOrder(db, {
    number: "1234",
    customerName: "Ana Pérez",
    orderedAt: minutesAgo(60),
    lines: [
      { quantity: 2, name: "Soap" },
      { quantity: 1, name: "Rush Order", physical: false },
      { quantity: 1, voids: [{ quantity: 1 }] },
    ],
  });
  const member = await createOrder(db, {
    number: "1240",
    customerName: "Ana Pérez",
    orderedAt: minutesAgo(30),
    lines: [{ quantity: 3, name: "Lotion" }],
  });
  const alone = await createOrder(db, { number: "1300", orderedAt: minutesAgo(5) });
  const group = await combineOrders(db, admin, {
    orders: [lead.order, member.order].map((o) => ({ id: o.id, expectedVersion: o.version })),
    reason: "Same address",
  });
  return { admin, lead, member, alone, group };
}

describe("OrderView.combined", () => {
  it("names the group and every member's number on each member, and null elsewhere", async () => {
    const { admin, lead, member, alone, group } = await combined();
    const ref = { groupId: group.id, leadOrderId: lead.order.id, numbers: ["1234", "1240"] };

    expect((await getOrder(db, admin, { id: lead.order.id })).combined).toEqual(ref);
    expect((await getOrder(db, admin, { id: member.order.id })).combined).toEqual(ref);
    expect((await getOrder(db, admin, { id: alone.order.id })).combined).toBeNull();
  });

  it("offers Combine to an Admin at any active stage, and Split on a member (#269)", async () => {
    const { admin, member, alone } = await combined();
    const picker = await createActor(db, ["PICKER"]);
    const picking = await createOrder(db, { status: "PICKING" });
    const held = await createOrder(db, {
      status: "ON_HOLD",
      heldFromStatus: "PENDING",
      holdReason: "x",
    });

    const aloneActions = (await getOrder(db, admin, { id: alone.order.id })).allowedActions;
    expect(aloneActions).toContain("combine");
    expect(aloneActions).not.toContain("split");
    // On a member, Combine adds orders to its combined order.
    expect((await getOrder(db, admin, { id: member.order.id })).allowedActions).toEqual(
      expect.arrayContaining(["combine", "split", "cancel"]),
    );
    expect((await getOrder(db, admin, { id: picking.order.id })).allowedActions).toContain(
      "combine",
    );
    expect((await getOrder(db, admin, { id: held.order.id })).allowedActions).not.toContain(
      "combine",
    );
    expect((await getOrder(db, picker, { id: alone.order.id })).allowedActions).not.toContain(
      "combine",
    );
  });
});

describe("listOrders", () => {
  it("carries each row's combined order and version", async () => {
    const { admin, lead, alone, group } = await combined();
    const page = await listOrders(db, admin, {});
    const byNumber = new Map(page.rows.map((r) => [r.number, r]));
    const ref = { groupId: group.id, leadOrderId: lead.order.id, numbers: ["1234", "1240"] };

    expect(byNumber.get("1234")).toMatchObject({ combined: ref, version: lead.order.version + 1 });
    expect(byNumber.get("1240")).toMatchObject({ combined: ref });
    expect(byNumber.get("1300")).toMatchObject({ combined: null, version: alone.order.version });
    expect(page.total).toBe(3);
  });

  it("filters to combined or not combined orders", async () => {
    const { admin } = await combined();
    const only = await listOrders(db, admin, { combined: true });
    expect(only.rows.map((r) => r.number).sort()).toEqual(["1234", "1240"]);
    expect(only.total).toBe(2);
    const not = await listOrders(db, admin, { combined: false });
    expect(not.rows.map((r) => r.number)).toEqual(["1300"]);
    expect(not.total).toBe(1);
  });
});

describe("getCombinedOrder", () => {
  it("lists the members, lead first, with their items grouped by order", async () => {
    const { admin, lead, member, group } = await combined();

    const view = await getCombinedOrder(db, admin, { groupId: group.id });

    expect(view).toMatchObject({
      id: group.id,
      leadOrderId: lead.order.id,
      dissolvedAt: null,
      createdBy: { name: "Test User" },
    });
    expect(view.members).toMatchObject([
      {
        id: lead.order.id,
        number: "1234",
        customerName: "Ana Pérez",
        status: "PENDING",
        // Active units of physical lines: Rush Order and the voided unit don't count.
        itemCount: 2,
        lines: [
          { name: "Soap", quantity: 2, activeQuantity: 2, physical: true },
          { name: "Rush Order", quantity: 1, physical: false },
          { quantity: 1, activeQuantity: 0, physical: true },
        ],
      },
      {
        id: member.order.id,
        number: "1240",
        itemCount: 3,
        lines: [{ name: "Lotion", quantity: 3 }],
      },
    ]);
  });

  it("is allowed for anyone who reads orders and forbidden without a role", async () => {
    const { group } = await combined();
    const picker = await createActor(db, ["PICKER"]);
    await expect(getCombinedOrder(db, picker, { groupId: group.id })).resolves.toMatchObject({
      id: group.id,
    });
    const nobody = await createActor(db, []);
    await expect(getCombinedOrder(db, nobody, { groupId: group.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });

  it("is not found for an unknown group", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await expect(
      getCombinedOrder(db, admin, { groupId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
});
