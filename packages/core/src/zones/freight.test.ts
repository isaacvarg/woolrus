import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { refetch, refreshRates } from "../carriers/rates";
import { completePack } from "../packing/complete";
import { getPackView } from "../packing/queries";
import {
  addPackage,
  addPallet,
  packRemaining,
  packUnits,
  setPackageBox,
  setWeight,
  unpackUnits,
} from "../packing/service";
import type { UserActor } from "../permissions";
import { completeQaWithLabels } from "../qa/complete";
import { getQaScreen } from "../qa/queries";
import { setVerified } from "../qa/verify";
import { shipOrders } from "../shipping/ship";

// SPEC-zones #235: a freight zone (pick → pack → QA) packs pallets, fetches no rates, buys no
// labels and doesn't ship from Ready. Carrier-label zones keep boxes only.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(
    `DELETE FROM pgboss.job WHERE name IN ('rates.fetch', 'labels.purchase')`,
  );
});

const key = () => crypto.randomUUID();
const jobs = async () =>
  (
    await db.$queryRawUnsafe<{ name: string }[]>(
      `SELECT name FROM pgboss.job WHERE name IN ('rates.fetch', 'labels.purchase')`,
    )
  ).map((j) => j.name);
const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

const freightZone = () =>
  db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

const pallet = { lengthIn: 48, widthIn: 40, heightIn: 52.5, weightOz: 12_800 };

/** A freight order in Packing, claimed by a fresh packer, with one line of `quantity` picked. */
async function freightPacking(spec: OrderSpec = {}, quantity = 4) {
  const zone = await freightZone();
  const packer = await createActor(db, ["PACKER"]);
  const built = await createOrder(db, {
    zoneId: zone.id,
    status: "PACKING",
    version: 2,
    claimedById: packer.userId,
    lines: [{ quantity, pickStatus: "PICKED" }],
    ...spec,
  });
  return { zone, packer, ...built };
}

const addOne = (packer: UserActor, orderId: string, dims = pallet) =>
  addPallet(db, packer, { orderId, ...dims, idempotencyKey: key() });

describe("pallets (SPEC-zones criterion 8)", () => {
  it("a freight zone adds pallets with their typed size and weight, labelled as pallets", async () => {
    const { packer, order } = await freightPacking();
    const result = await addOne(packer, order.id);

    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]).toMatchObject({
      number: 1,
      kind: "PALLET",
      box: null,
      dimensions: { lengthIn: 48, widthIn: 40, heightIn: 52.5 },
      weightOz: 12_800,
      // No box suggestion and no box checks for a pallet.
      suggestion: { kind: "none" },
      trips: [],
    });
    expect(result.suggestion).toEqual({ kind: "none" });
  });

  it("refuses a box in a freight zone", async () => {
    const { packer, order } = await freightPacking();
    await expect(
      addPackage(db, packer, {
        orderId: order.id,
        box: { lengthIn: 10, widthIn: 8, heightIn: 4 },
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.packing.kindNotAllowed" });
    expect(await db.package.count()).toBe(0);
  });

  it("refuses a pallet in a carrier-label zone", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const { order } = await createOrder(db, {
      status: "PACKING",
      claimedById: packer.userId,
      lines: [{ pickStatus: "PICKED" }],
    });
    await expect(addOne(packer, order.id)).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.packing.kindNotAllowed",
    });
    expect(await db.package.count()).toBe(0);
  });

  it("refuses a pallet to anyone who can't pack", async () => {
    const { order } = await freightPacking();
    const picker = await createActor(db, ["PICKER"]);
    await expect(addOne(picker, order.id)).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("lets a pallet's size be retyped but never given a box", async () => {
    const { packer, order } = await freightPacking();
    const { packages } = await addOne(packer, order.id);
    const packageId = packages[0]?.id as string;
    const box = await db.box.create({
      data: { name: "Medium", lengthIn: 12, widthIn: 10, heightIn: 8 },
    });

    await expect(
      setPackageBox(db, packer, { packageId, box: { boxId: box.id } }),
    ).rejects.toMatchObject({ messageKey: "errors.packing.kindNotAllowed" });
    const resized = await setPackageBox(db, packer, {
      packageId,
      box: { lengthIn: 48, widthIn: 40, heightIn: 60 },
    });
    expect(resized.packages[0]?.dimensions).toEqual({ lengthIn: 48, widthIn: 40, heightIn: 60 });
  });

  it("weighs pallets past the parcel max, while boxes keep it", async () => {
    const { packer, order } = await freightPacking();
    const { packages } = await addOne(packer, order.id);
    const result = await setWeight(db, packer, {
      packageId: packages[0]?.id as string,
      weightOz: 20_000,
    });
    expect(result.packages[0]?.weightOz).toBe(20_000);

    const boxPacker = await createActor(db, ["PACKER"]);
    const boxed = await createOrder(db, {
      status: "PACKING",
      claimedById: boxPacker.userId,
      packages: [{}],
    });
    await expect(
      setWeight(db, boxPacker, { packageId: boxed.packages[0]?.id as string, weightOz: 2401 }),
    ).rejects.toMatchObject({ messageKey: "errors.validation" });
  });

  it("splits and merges a line's units across pallets as with boxes", async () => {
    const { packer, order, items } = await freightPacking();
    const orderItemId = items[0]?.id as string;
    await addOne(packer, order.id);
    const { packages } = await addOne(packer, order.id);
    const [first, second] = packages.map((p) => p.id) as [string, string];

    await packUnits(db, packer, { packageId: first, orderItemId, quantity: 3 });
    let result = await packRemaining(db, packer, { packageId: second });
    expect(result.lines[0]?.packedIn).toEqual([
      { packageId: first, number: 1, quantity: 3 },
      { packageId: second, number: 2, quantity: 1 },
    ]);

    // Merge: everything onto the second pallet.
    await unpackUnits(db, packer, { packageId: first, orderItemId, quantity: 3 });
    result = await packRemaining(db, packer, { packageId: second });
    expect(result.lines[0]?.packedIn).toEqual([{ packageId: second, number: 2, quantity: 4 }]);
    expect(result.unmet).toEqual([
      { messageKey: "errors.workflow.gate.packageEmpty", params: { package: 1 } },
    ]);
  });

  it("the database refuses a pallet with a box or without its full size and weight", async () => {
    const { order } = await freightPacking();
    const box = await db.box.create({ data: { name: "B", lengthIn: 1, widthIn: 1, heightIn: 1 } });
    const base = { orderId: order.id, kind: "PALLET" as const, ...pallet };
    await expect(
      db.package.create({ data: { ...base, number: 1, boxId: box.id } }),
    ).rejects.toThrow(/packages_pallet_shape_check/);
    await expect(
      db.package.create({ data: { ...base, number: 2, heightIn: null } }),
    ).rejects.toThrow(/packages_pallet_shape_check/);
    await expect(
      db.package.create({ data: { ...base, number: 3, weightOz: null } }),
    ).rejects.toThrow(/packages_pallet_shape_check/);
  });
});

describe("freight pick → pack → QA (SPEC-zones criteria 5–7)", () => {
  it("packing completes to QA through palletsPacked, with no rate fetch", async () => {
    const { packer, order } = await freightPacking({}, 2);
    const view = await getPackView(db, packer, { orderId: order.id });
    expect(view.shippingMode).toBe("FREIGHT");

    const { packages } = await addOne(packer, order.id);
    await packRemaining(db, packer, { packageId: packages[0]?.id as string });
    const before = await orderRow(order.id);

    await completePack(db, packer, { orderId: order.id, expectedVersion: 2, after: "queue" });

    const after = await orderRow(order.id);
    expect(after.status).toBe("QA");
    expect(await jobs()).toEqual([]);
    expect(after.rateGeneration).toBe(before.rateGeneration);
    expect(await db.package.findMany({ select: { ratesStatus: true } })).toEqual([
      { ratesStatus: "NONE" },
    ]);
  });

  it("packing refuses a box or an unassigned unit in a freight zone", async () => {
    const { packer, order } = await freightPacking({
      packages: [{ items: [{ line: 0, quantity: 3 }] }],
    });
    await expect(
      completePack(db, packer, { orderId: order.id, expectedVersion: 2, after: "queue" }),
    ).rejects.toMatchObject({
      messageKey: "errors.workflow.gateFailed",
      unmet: expect.arrayContaining([
        { messageKey: "errors.workflow.gate.lineUnderPacked", params: expect.any(Object) },
        { messageKey: "errors.workflow.gate.packageNotPallet", params: { package: 1 } },
      ]),
    });
  });

  // This file imports nothing from `freight/placards`: the check must hold without it (fail closed).
  it("asks freight's require-placards check, which holds without importing freight", async () => {
    const { packer, order } = await freightPacking({
      packages: [{ pallet: true, items: [{ line: 0, quantity: 4 }] }],
    });
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, freightRequirePlacards: true },
      update: { freightRequirePlacards: true },
    });
    await expect(
      completePack(db, packer, { orderId: order.id, expectedVersion: 2, after: "queue" }),
    ).rejects.toMatchObject({
      unmet: [{ messageKey: "errors.freight.placardsMissing", params: { package: 1 } }],
    });

    await db.package.updateMany({
      where: { orderId: order.id },
      data: { placardPrintedAt: new Date(), placardAppliedAt: new Date() },
    });
    await completePack(db, packer, { orderId: order.id, expectedVersion: 2, after: "queue" });
    expect((await orderRow(order.id)).status).toBe("QA");
  });

  it("QA verifies per pallet and completes to Ready, buying nothing and fetching no rates", async () => {
    const zone = await freightZone();
    const qa = await createActor(db, ["QA"]);
    const { order, packages } = await createOrder(db, {
      zoneId: zone.id,
      status: "QA",
      version: 5,
      claimedById: qa.userId,
      // Charged nothing for shipping, so a carrier order would trip the cost guard.
      lines: [{ quantity: 3, pickStatus: "PICKED" }],
      packages: [
        { pallet: true, items: [{ line: 0, quantity: 2 }] },
        { pallet: true, items: [{ line: 0, quantity: 1 }] },
      ],
    });

    const screen = await getQaScreen(db, qa, { orderId: order.id });
    expect(screen.shippingMode).toBe("FREIGHT");
    expect(screen.packages.map((p) => p.kind)).toEqual(["PALLET", "PALLET"]);
    expect(screen.unmet.map((u) => u.messageKey)).toEqual([
      "errors.workflow.gate.packageNotVerified",
      "errors.workflow.gate.packageNotVerified",
    ]);

    for (const pkg of packages) {
      const rows = await db.packageItem.findMany({ where: { packageId: pkg.id } });
      for (const row of rows) {
        await setVerified(db, qa, { packageItemId: row.id, verified: true, idempotencyKey: key() });
      }
    }
    expect((await getQaScreen(db, qa, { orderId: order.id })).unmet).toEqual([]);

    await completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 5 });

    expect((await orderRow(order.id)).status).toBe("READY");
    expect(await db.shippingLabel.count()).toBe(0);
    expect(await db.shippingRate.count()).toBe(0);
    expect(await jobs()).toEqual([]);
  });

  it("QA won't complete with an unverified pallet", async () => {
    const zone = await freightZone();
    const qa = await createActor(db, ["QA"]);
    const { order } = await createOrder(db, {
      zoneId: zone.id,
      status: "QA",
      claimedById: qa.userId,
      lines: [{ quantity: 1, pickStatus: "PICKED" }],
      packages: [{ pallet: true, items: [{ line: 0, quantity: 1 }] }],
    });
    await expect(
      completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 1 }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.gateFailed" });
    expect(await jobs()).toEqual([]);
  });

  it("refuses to refresh rates for a freight order", async () => {
    const zone = await freightZone();
    const qa = await createActor(db, ["QA"]);
    const { order } = await createOrder(db, {
      zoneId: zone.id,
      status: "QA",
      claimedById: qa.userId,
      packages: [{ pallet: true, items: [{ line: 0, quantity: 1 }] }],
    });
    await expect(refreshRates(db, qa, { orderId: order.id })).rejects.toMatchObject({
      messageKey: "errors.carriers.freightNoRates",
    });
    expect(await jobs()).toEqual([]);
  });

  it("an address change in QA asks for no rates for a freight order", async () => {
    const zone = await freightZone();
    const { order } = await createOrder(db, {
      zoneId: zone.id,
      status: "QA",
      packages: [{ pallet: true, items: [{ line: 0, quantity: 1 }] }],
    });
    await db.$transaction((tx) => refetch(tx, order.id, "ADDRESS_CHANGE", { dropRates: true }));
    expect(await jobs()).toEqual([]);
    expect(await db.package.findMany({ select: { ratesStatus: true } })).toEqual([
      { ratesStatus: "NONE" },
    ]);
  });

  it("refuses to ship a freight order from Ready", async () => {
    const zone = await freightZone();
    const shipper = await createActor(db, ["SHIPPER"]);
    const { order } = await createOrder(db, {
      zoneId: zone.id,
      status: "READY",
      packages: [{ pallet: true, items: [{ line: 0, quantity: 1, verified: true }] }],
    });
    const { results } = await shipOrders(db, shipper, {
      orderIds: [order.id],
      confirmUnprinted: true,
      idempotencyKey: key(),
    });
    expect(results).toEqual([
      expect.objectContaining({ ok: false, messageKey: "errors.workflow.illegalTransition" }),
    ]);
    expect((await orderRow(order.id)).status).toBe("READY");
  });
});
