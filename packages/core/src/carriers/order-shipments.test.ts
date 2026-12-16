import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createRateSet } from "../../test/factories";
import { createLinkedLabel } from "../../test/labels";
import { demoRate, verifiedQaOrder } from "../../test/qa-fixtures";
import { getOrderShipping } from "./rates";

// Issue #357: how the order's boxes ship together, for the Shipping tab.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/** Three boxes with singles at 450, and boxes 2+3 quoted together at 700. */
async function order({ grouped }: { grouped: boolean }) {
  const built = await verifiedQaOrder(db, 3);
  const pair = built.packages.slice(1);
  const ids = pair.map((p) => p.id);
  const set = await createRateSet(db, built.order.id, pair);
  if (grouped) {
    await db.shippingRate.updateMany({
      where: { rateSet: { packages: { some: { packageId: { in: ids } } } } },
      data: { selected: false },
    });
  }
  await demoRate(db, ids[0] as string, {
    rateSetId: set.id,
    amountCents: 700,
    selected: grouped,
  });
  const picker = await createActor(db, ["PICKER"]);
  const read = () => getOrderShipping(db, picker, { orderId: built.order.id });
  return { ...built, ids, read };
}

const view = ({ shipments }: Awaited<ReturnType<typeof getOrderShipping>>) =>
  shipments.map((s) => [
    s.key,
    s.label?.status ?? null,
    s.rates.filter((r) => r.selected).map((r) => r.amountCents),
  ]);

describe("getOrderShipping shipments", () => {
  it("follows the selected grouping before any label is bought", async () => {
    const { read } = await order({ grouped: true });
    const shipping = await read();
    expect(view(shipping)).toEqual([
      ["1", null, [450]],
      ["2+3", null, [700]],
    ]);
    expect(shipping.packages).toHaveLength(3);
  });

  it("keeps boxes apart when the grouping was quoted but not selected", async () => {
    const { read } = await order({ grouped: false });
    expect(view(await read())).toEqual([
      ["1", null, [450]],
      ["2", null, [450]],
      ["3", null, [450]],
    ]);
  });

  it("gives a label covering two boxes its service, price, tracking numbers and quotes", async () => {
    const { read, order: o, ids } = await order({ grouped: true });
    await createLinkedLabel(db, {
      orderId: o.id,
      packageIds: ids,
      trackingNumbers: ["1Z2", "1Z3"],
      data: { quotedAmountCents: 700 },
    });
    const { shipments } = await read();
    expect(shipments[1]).toMatchObject({
      key: "2+3",
      packageNumbers: [2, 3],
      label: {
        status: "ACTIVE",
        provider: "SHIPSTATION",
        carrierName: "usps",
        serviceName: "usps_ground_advantage",
        price: { amountCents: 700, currency: "USD" },
        boxes: [
          { number: 2, trackingNumber: "1Z2" },
          { number: 3, trackingNumber: "1Z3" },
        ],
      },
      rates: [{ amountCents: 700, selected: true }],
    });
  });

  it("goes by the label when its boxes' quotes are gone, and ignores a voided one", async () => {
    const { read, order: o, ids } = await order({ grouped: false });
    await createLinkedLabel(db, { orderId: o.id, packageIds: ids, status: "VOIDED" });
    expect(view(await read()).map(([key]) => key)).toEqual(["1", "2", "3"]);

    await db.rateSet.deleteMany({ where: { orderId: o.id } });
    await createLinkedLabel(db, { orderId: o.id, packageIds: ids });
    expect(view(await read())).toEqual([
      ["1", null, []],
      ["2+3", "ACTIVE", []],
    ]);
  });

  it("shows a box changed since its quote as the whole shipment's state", async () => {
    const { read, ids } = await order({ grouped: true });
    await db.package.update({ where: { id: ids[1] as string }, data: { ratesStatus: "STALE" } });
    expect((await read()).shipments[1]?.ratesStatus).toBe("STALE");
  });
});
