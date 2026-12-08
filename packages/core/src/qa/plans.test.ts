import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, createRate, createRateSet, singleRateSetId } from "../../test/factories";
import { listPlans, selectPlan } from "./plans";
import { getQaScreen } from "./queries";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/**
 * A 3-box order in QA, claimed by a QA user. Each box alone is $10.00 (selected: one per box,
 * $30.00); 1+2 is $15.00, 1+3 and 2+3 $19.00, 1+2+3 $26.00. So "1+2 · 3" ($25.00) is cheapest.
 */
async function threeBoxes(extra: { label?: "ACTIVE"; claimed?: boolean } = {}) {
  const qa = await createActor(db, ["QA"]);
  const built = await createOrder(db, {
    status: "QA",
    ...(extra.claimed === false ? {} : { claimedById: qa.userId }),
    lines: [{ quantity: 3, pickStatus: "PICKED" }],
    packages: [
      { items: [{ line: 0, quantity: 1 }], ...(extra.label ? { label: extra.label } : {}) },
      { items: [{ line: 0, quantity: 1 }] },
      { items: [{ line: 0, quantity: 1 }] },
    ],
  });
  const [p1, p2, p3] = built.packages;
  if (!p1 || !p2 || !p3) throw new Error("packages");
  const single = async (p: { id: string }) => {
    await createRate(db, p.id, { selected: true, amountCents: 1000 });
    return singleRateSetId(db, p.id);
  };
  const s1 = await single(p1);
  const s2 = await single(p2);
  const s3 = await single(p3);
  const group = async (members: (typeof p1)[], amountCents: number) => {
    const set = await createRateSet(db, built.order.id, members);
    const rate = await createRate(db, (members[0] as typeof p1).id, {
      rateSetId: set.id,
      amountCents,
    });
    return { set: set.id, rate: rate.id };
  };
  const g12 = await group([p1, p2], 1500);
  const g13 = await group([p1, p3], 1900);
  const g23 = await group([p2, p3], 1900);
  const g123 = await group([p1, p2, p3], 2600);
  return { qa, ...built, p1, p2, p3, s1, s2, s3, g12, g13, g23, g123 };
}

const selectedSetIds = async (orderId: string) =>
  (
    await db.shippingRate.findMany({
      where: { selected: true, rateSet: { orderId } },
      select: { rateSetId: true },
    })
  )
    .map((r) => r.rateSetId)
    .sort();

const planAudits = () => db.auditEvent.findMany({ where: { action: "plan.select" } });

describe("qa.screen shipments", () => {
  it("returns the selected plan's shipments, the totals and each box's shipment", async () => {
    const { qa, order, s3, g12 } = await threeBoxes();
    await selectPlan(db, qa, { orderId: order.id, rateSetIds: [g12.set, s3] });
    await db.order.update({ where: { id: order.id }, data: { plansStatus: "FETCHING" } });

    const view = await getQaScreen(db, qa, { orderId: order.id });

    expect(
      view.shipments.map((s) => [s.key, s.packageNumbers, s.selectedRate.amountCents]),
    ).toEqual([
      ["1+2", [1, 2], 1500],
      ["3", [3], 1000],
    ]);
    expect(view.shipments[0]?.rates).toEqual([
      expect.objectContaining({ amountCents: 1500, selected: true, cheapest: true }),
    ]);
    expect(view.plansStatus).toBe("FETCHING");
    expect(view.cheapestPlanCents).toBe(2500);
    expect(view.oneLabelPerBoxCents).toBe(3000);
    expect(view.planReason).toBeNull();
    expect(view.packages.map((p) => p.shipmentKey)).toEqual(["1+2", "1+2", "3"]);
  });

  it("gives a grouped box its shipment's rate, as the drawer shows it", async () => {
    const { qa, order, s3, g12 } = await threeBoxes();
    await selectPlan(db, qa, { orderId: order.id, rateSetIds: [g12.set, s3] });

    const view = await getQaScreen(db, qa, { orderId: order.id });

    expect(view.packages.map((p) => p.selectedRate?.amountCents)).toEqual([1500, 1500, 1000]);
  });

  it("shows one shipment per box before groupings", async () => {
    const { qa, order } = await threeBoxes();
    const view = await getQaScreen(db, qa, { orderId: order.id });
    expect(view.shipments.map((s) => s.key)).toEqual(["1", "2", "3"]);
    expect(view.plansStatus).toBe("NONE");
  });
});

describe("listPlans", () => {
  // The three boxes are alike (same box and weight), so "1+3 · 2" and "1 · 2+3" are "1+2 · 3".
  it("lists every plan cheapest first, flagging the cheapest, one per box and the selected", async () => {
    const { qa, order } = await threeBoxes();

    const { plans } = await listPlans(db, qa, { orderId: order.id });

    expect(plans.map((p) => [p.shipments.map((s) => s.key).join(" · "), p.totalCents])).toEqual([
      ["1+2 · 3", 2500],
      ["1+2+3", 2600],
      ["1 · 2 · 3", 3000],
    ]);
    expect(plans.map((p) => [p.cheapest, p.oneLabelPerBox, p.selected])).toEqual([
      [true, false, false],
      [false, false, false],
      [false, true, true],
    ]);
    expect(plans[0]?.shipments[0]).toMatchObject({ packageNumbers: [1, 2], amountCents: 1500 });
  });

  it("is allowed with order.read and forbidden without it", async () => {
    const { order } = await threeBoxes();
    const shipper = await createActor(db, ["SHIPPER"]);
    await expect(listPlans(db, shipper, { orderId: order.id })).resolves.toBeDefined();
    const nobody = await createActor(db, []);
    await expect(listPlans(db, nobody, { orderId: order.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });
});

describe("selectPlan", () => {
  it("moves to a dearer plan with an optional reason", async () => {
    const { qa, order, g123 } = await threeBoxes();

    const result = await selectPlan(db, qa, {
      orderId: order.id,
      rateSetIds: [g123.set],
      reason: "OTHER",
      note: " keep together ",
    });

    expect(await selectedSetIds(order.id)).toEqual([g123.set]);
    expect(result.shipments.map((s) => s.key)).toEqual(["1+2+3"]);
    expect(result.planReason).toEqual({ reason: "OTHER", note: "keep together" });
    const saved = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(saved).toMatchObject({
      planChosenById: qa.userId,
      planSelectionReason: "OTHER",
      planSelectionNote: "keep together",
    });
    const [audit, ...rest] = await planAudits();
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ entityType: "Order", entityId: order.id, orderId: order.id });
    expect(audit?.before).toMatchObject({ keys: ["1", "2", "3"] });
    expect(audit?.after).toMatchObject({
      keys: ["1+2+3"],
      totalCents: 2600,
      cheapestPlanCents: 2500,
      reason: "OTHER",
    });
  });

  it("selects the cheapest plan without a reason, and choosing it again changes nothing", async () => {
    const { qa, order, s3, g12 } = await threeBoxes();
    await selectPlan(db, qa, { orderId: order.id, rateSetIds: [g12.set, s3] });
    await selectPlan(db, qa, { orderId: order.id, rateSetIds: [s3, g12.set] });

    expect(await selectedSetIds(order.id)).toEqual([g12.set, s3].sort());
    expect(await planAudits()).toHaveLength(1);
  });

  it("refuses a reason on the cheapest plan", async () => {
    const { qa, order, s3, g12, s1, s2 } = await threeBoxes();
    await expect(
      selectPlan(db, qa, {
        orderId: order.id,
        rateSetIds: [g12.set, s3],
        reason: "FASTER_DELIVERY",
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.qa.reasonNotNeeded" });
    expect(await selectedSetIds(order.id)).toEqual([s1, s2, s3].sort());
  });

  it.each([
    ["leaves a box out", (s: Awaited<ReturnType<typeof threeBoxes>>) => [s.g12.set]],
    ["covers a box twice", (s: Awaited<ReturnType<typeof threeBoxes>>) => [s.g12.set, s.g23.set]],
  ])("refuses a plan that %s", async (_, sets) => {
    const setup = await threeBoxes();
    await expect(
      selectPlan(db, setup.qa, { orderId: setup.order.id, rateSetIds: sets(setup) }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.qa.planIncomplete" });
    expect(await selectedSetIds(setup.order.id)).toEqual([setup.s1, setup.s2, setup.s3].sort());
    expect(await planAudits()).toEqual([]);
  });

  it("refuses a set of another order", async () => {
    const setup = await threeBoxes();
    const other = await threeBoxes();
    await expect(
      selectPlan(db, setup.qa, {
        orderId: setup.order.id,
        rateSetIds: [setup.g12.set, other.s3],
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses a box with a live label", async () => {
    const { qa, order, g123 } = await threeBoxes({ label: "ACTIVE" });
    await expect(
      selectPlan(db, qa, { orderId: order.id, rateSetIds: [g123.set] }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.qa.packageHasLabel" });
  });

  it("refuses an order the actor hasn't claimed", async () => {
    const { qa, order, g123 } = await threeBoxes({ claimed: false });
    await expect(
      selectPlan(db, qa, { orderId: order.id, rateSetIds: [g123.set] }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.workflow.claimRequired" });
  });

  it("is forbidden without label.purchase", async () => {
    const { order, g123 } = await threeBoxes();
    const packer = await createActor(db, ["PACKER"]);
    await expect(
      selectPlan(db, packer, { orderId: order.id, rateSetIds: [g123.set] }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});
