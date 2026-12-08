import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createRateSet } from "../../test/factories";
import { demoRate, fakeProvider, purchaseCalls, verifiedQaOrder } from "../../test/qa-fixtures";
import { ShippingError } from "../adapters/shipping/errors";
import { createMemoryStorage } from "../adapters/storage/memory";
import { completeQaWithLabels } from "./complete";
import { labelCostCents } from "./cost-guard";
import { purchaseLabels } from "./purchase";

// SPEC-shipment-plans "QA" purchase (#345): one label per selected rate set.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = 'labels.purchase'`);
});

/**
 * A verified order with `count` boxes (singles at 450 each, all selected) and the group sets
 * `groups` (box numbers) at `groupCents`. `selected` groups replace their boxes' singles.
 */
async function planned(
  count: number,
  groups: { boxes: number[]; cents: number; selected: boolean }[],
) {
  const built = await verifiedQaOrder(db, count);
  const box = (n: number) => built.packages[n - 1] as { id: string; number: number };
  for (const group of groups) {
    const members = group.boxes.map(box);
    const set = await createRateSet(db, built.order.id, members);
    if (group.selected) {
      await db.shippingRate.updateMany({
        where: { rateSet: { packages: { some: { packageId: { in: members.map((m) => m.id) } } } } },
        data: { selected: false },
      });
    }
    await demoRate(db, members[0]?.id as string, {
      rateSetId: set.id,
      amountCents: group.cents,
      selected: group.selected,
    });
  }
  const provider = fakeProvider();
  const storage = createMemoryStorage();
  const payload = { orderId: built.order.id, requestedById: built.qa.userId };
  /** `confirmCost` stands for QA's Buy anyway when the labels cost more than the guard allows. */
  const complete = async (confirmCost = false) => {
    const fresh = await db.order.findUniqueOrThrow({ where: { id: built.order.id } });
    return completeQaWithLabels(db, built.qa, {
      orderId: built.order.id,
      expectedVersion: fresh.version,
      confirmCost,
    });
  };
  const run = () => purchaseLabels(db, { providers: [provider], storage }, payload);
  return { ...built, box, provider, storage, payload, complete, run };
}

/** Each label's boxes by number, in position order, with their tracking numbers. */
const labelBoxes = async () =>
  (
    await db.shippingLabel.findMany({
      orderBy: { createdAt: "asc" },
      include: {
        packages: { orderBy: { position: "asc" }, include: { package: true } },
      },
    })
  ).map((l) => ({
    status: l.status,
    trackingNumber: l.trackingNumber,
    boxes: l.packages.map((p) => p.package.number),
    tracking: l.packages.map((p) => p.trackingNumber),
    live: l.packages.map((p) => p.live),
  }));

const status = async (orderId: string) =>
  (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status;

const shipToWith = (line2: string) => ({
  name: "T",
  address1: "1 Main St",
  address2: line2,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
});

describe("buying one label per shipment", () => {
  it("a 1+2 · 3 plan records two PURCHASING labels, the first covering boxes 1 and 2", async () => {
    const { complete } = await planned(3, [{ boxes: [1, 2], cents: 700, selected: true }]);

    await complete();

    expect(await labelBoxes()).toMatchObject([
      { status: "PURCHASING", boxes: [1, 2], live: [true, true] },
      { status: "PURCHASING", boxes: [3], live: [true] },
    ]);
    const quoted = await db.shippingLabel.findMany({ orderBy: { createdAt: "asc" } });
    expect(quoted.map((l) => l.quotedAmountCents)).toEqual([700, 450]);
  });

  it("buys two labels; the 2-box label stores a distinct tracking number per box", async () => {
    const { complete, run, provider, order } = await planned(3, [
      { boxes: [1, 2], cents: 700, selected: true },
    ]);
    await complete();

    await run();

    expect(purchaseCalls(provider)).toBe(2);
    const [pair, single] = await labelBoxes();
    expect(pair).toMatchObject({ status: "ACTIVE", boxes: [1, 2] });
    expect(pair?.tracking.every((t) => t !== null)).toBe(true);
    expect(new Set(pair?.tracking).size).toBe(2);
    expect(pair?.tracking[0]).toBe(pair?.trackingNumber);
    expect(single).toMatchObject({ status: "ACTIVE", boxes: [3] });
    expect(await status(order.id)).toBe("READY");
  });

  it("buys alike shipments that share a copied rate with a fresh rate each", async () => {
    // Boxes 1+2 and 3+4 are alike: the grouping was quoted once and copied to both sets.
    const { complete, run, provider, order } = await planned(4, [
      { boxes: [1, 2], cents: 1500, selected: true },
      { boxes: [3, 4], cents: 1500, selected: true },
    ]);
    const bought = vi.spyOn(provider, "purchaseLabel");
    await complete(true);

    await run();

    const rateIds = bought.mock.calls.map(([input]) => input.rate.providerRateId);
    expect(rateIds).toHaveLength(2);
    expect(new Set(rateIds).size).toBe(2);
    expect(rateIds).not.toContain("se-rate:se-demo-ground:demo_ground:1500");
    expect((await labelBoxes()).map((l) => [l.status, l.boxes])).toEqual([
      ["ACTIVE", [1, 2]],
      ["ACTIVE", [3, 4]],
    ]);
    expect(await status(order.id)).toBe("READY");
  });

  it("fails a copied rate whose fresh quote is dearer than the one QA approved", async () => {
    const { complete, run } = await planned(4, [
      { boxes: [1, 2], cents: 300, selected: true },
      { boxes: [3, 4], cents: 300, selected: true },
    ]);
    await complete();

    await run();

    const labels = await db.shippingLabel.findMany({ select: { status: true, error: true } });
    expect(labels).toEqual([
      { status: "PURCHASE_FAILED", error: "errors.qa.rateExpired" },
      { status: "PURCHASE_FAILED", error: "errors.qa.rateExpired" },
    ]);
  });

  it("buys a grouping's own rate as quoted when no other shipment holds it", async () => {
    const { complete, run, provider } = await planned(3, [
      { boxes: [1, 2], cents: 700, selected: true },
    ]);
    const bought = vi.spyOn(provider, "purchaseLabel");
    await complete();

    await run();

    expect(bought.mock.calls.map(([input]) => input.rate.providerRateId)).toContain(
      "se-rate:se-demo-ground:demo_ground:700",
    );
  });

  it("a retried purchase never buys twice", async () => {
    const { complete, run, provider } = await planned(3, [
      { boxes: [1, 2], cents: 700, selected: true },
    ]);
    await complete();

    await Promise.all([run(), run()]);
    await run();

    expect(purchaseCalls(provider)).toBe(2);
  });

  it("a reconciled purchase whose answer was lost finds the label and its tracking numbers", async () => {
    const { complete, run, provider } = await planned(2, [
      { boxes: [1, 2], cents: 700, selected: true },
    ]);
    await complete();
    const real = provider.purchaseLabel.bind(provider);
    const spy = vi.spyOn(provider, "purchaseLabel").mockImplementation(async (input) => {
      await real(input);
      throw new ShippingError("timeout", "purchaseLabel timeout");
    });
    await expect(run()).rejects.toThrow();
    spy.mockRestore();

    await run();

    expect(purchaseCalls(provider)).toBe(1);
    const [pair] = await labelBoxes();
    expect(pair).toMatchObject({ status: "ACTIVE", boxes: [1, 2] });
    expect(new Set(pair?.tracking.filter(Boolean)).size).toBe(2);
  });

  it("when one shipment fails, the bought label stays and the next Complete QA buys only the failed one", async () => {
    // Alike shipments share a copied rate, so each is quoted again at purchase (at most 1500).
    const { complete, run, provider, order } = await planned(4, [
      { boxes: [1, 2], cents: 1500, selected: true },
      { boxes: [3, 4], cents: 1500, selected: true },
    ]);
    await db.order.update({ where: { id: order.id }, data: { shipTo: shipToWith("FAIL-BUY-3") } });
    await complete(true);

    await run();

    expect(await labelBoxes()).toMatchObject([
      { status: "ACTIVE", boxes: [1, 2], live: [true, true] },
      { status: "PURCHASE_FAILED", boxes: [3, 4], live: [false, false] },
    ]);
    expect(await status(order.id)).toBe("QA");

    await db.order.update({ where: { id: order.id }, data: { shipTo: shipToWith("") } });
    await complete(true);
    await run();

    expect(purchaseCalls(provider)).toBe(3);
    const rows = await labelBoxes();
    expect(rows.filter((l) => l.status === "ACTIVE").map((l) => l.boxes)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(await status(order.id)).toBe("READY");
  });
});

describe("cost guard and plan records", () => {
  it("the cost guard counts each label once, bought or about to be", async () => {
    const { complete, order } = await planned(3, [{ boxes: [1, 2], cents: 700, selected: true }]);
    expect(await labelCostCents(db, order.id)).toBe(1150);

    await complete();

    expect(await labelCostCents(db, order.id)).toBe(1150);
  });

  it("copies the plan's selection reason to each label and records the chosen and cheapest totals", async () => {
    // One per box is selected (1350) though 1+2 · 3 would cost 1150.
    const { complete, order } = await planned(3, [{ boxes: [1, 2], cents: 700, selected: false }]);
    await db.order.update({
      where: { id: order.id },
      data: { planSelectionReason: "OTHER", planSelectionNote: "separate boxes" },
    });

    await complete();

    const labels = await db.shippingLabel.findMany();
    expect(labels).toHaveLength(3);
    for (const label of labels) {
      expect(label).toMatchObject({
        selectionReason: "OTHER",
        selectionNote: "separate boxes",
      });
    }
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      chosenPlanCents: 1350,
      cheapestPlanCents: 1150,
    });
  });

  it("keeps the rate's own reason when the plan has none", async () => {
    const { complete, order, rates } = await planned(2, []);
    await db.shippingRate.update({
      where: { id: rates[0]?.id },
      data: { selectionReason: "FASTER_DELIVERY" },
    });

    await complete();

    const labels = await db.shippingLabel.findMany({
      include: { packages: { include: { package: true } } },
    });
    const first = (n: number) => labels.find((l) => l.packages[0]?.package.number === n);
    expect(first(1)?.selectionReason).toBe("FASTER_DELIVERY");
    expect(first(2)?.selectionReason).toBeNull();
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      chosenPlanCents: 900,
      cheapestPlanCents: 900,
    });
  });
});
