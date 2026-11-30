import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { reportIssue } from "../exceptions/issues";
import { voidItem } from "../exceptions/voids";
import { completePack, lockNextPacking } from "../packing/complete";
import { getPackView } from "../packing/queries";
import { addPallet, packRemaining } from "../packing/service";
import { completePick } from "../picking/complete";
import { completeQaWithLabels } from "../qa/complete";
import { getQaScreen } from "../qa/queries";
import { scanVerify } from "../qa/scan";
import { setVerified } from "../qa/verify";
import { getOrder } from "../workflow/queries";
import { completePicking, completeQa, forceStatus } from "../workflow/service";

// SPEC-zones #236: a pick → QA → pack freight zone. QA verifies the picked lines (no packages
// yet), then Packing builds pallets and finishes to Ready, with no rates or labels anywhere.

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
const lineRow = (id: string) => db.orderItem.findUniqueOrThrow({ where: { id } });

const qaFirstZone = () =>
  db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
  });

/** A QA-first order in QA, claimed by a fresh QA user: 3 drums and 1 strap picked, 1 service line. */
async function inQa(spec: OrderSpec = {}) {
  const zone = await qaFirstZone();
  const qa = await createActor(db, ["QA"], { zoneIds: [zone.id] });
  const built = await createOrder(db, {
    zoneId: zone.id,
    status: "QA",
    version: 3,
    claimedById: qa.userId,
    lines: [
      { name: "Drum", quantity: 3, pickStatus: "PICKED", sku: "DRUM-1", barcode: "777" },
      { name: "Strap", quantity: 1, pickStatus: "PICKED", sku: "STRAP-1" },
      { name: "Rush", quantity: 1, physical: false },
    ],
    ...spec,
  });
  const [drum, strap, rush] = built.items;
  if (!drum || !strap || !rush) throw new Error("no lines");
  const scan = (code: string, scanId = key()) =>
    scanVerify(db, qa, { orderId: built.order.id, code, scanId });
  return { zone, qa, ...built, drum, strap, rush, scan };
}

describe("picking in a pick → QA → pack zone", () => {
  it("completes picking to QA, by the picker screen and the stage helper", async () => {
    const zone = await qaFirstZone();
    const picker = await createActor(db, ["PICKER"], { zoneIds: [zone.id] });
    const spec: OrderSpec = {
      zoneId: zone.id,
      status: "PICKING",
      claimedById: picker.userId,
      lines: [{ quantity: 2, pickStatus: "PICKED" }],
    };
    const a = await createOrder(db, spec);
    const b = await createOrder(db, spec);

    await completePick(db, picker, {
      orderId: a.order.id,
      expectedVersion: a.order.version,
      after: "queue",
    });
    await completePicking(db, picker, { orderId: b.order.id, expectedVersion: b.order.version });

    expect((await orderRow(a.order.id)).status).toBe("QA");
    expect((await orderRow(b.order.id)).status).toBe("QA");
  });

  it("refuses to go on to packing an order whose next stage is QA", async () => {
    const zone = await qaFirstZone();
    const picker = await createActor(db, ["PICKER", "PACKER"], { zoneIds: [zone.id] });
    const { order } = await createOrder(db, {
      zoneId: zone.id,
      status: "PICKING",
      claimedById: picker.userId,
      lines: [{ quantity: 2, pickStatus: "PICKED" }],
    });
    await expect(
      completePick(db, picker, {
        orderId: order.id,
        expectedVersion: order.version,
        after: "pack",
      }),
    ).rejects.toMatchObject({ messageKey: "errors.picking.packNotNext" });
    expect((await orderRow(order.id)).status).toBe("PICKING");
  });
});

describe("QA before packing (SPEC-zones criterion 7)", () => {
  it("lists the picked physical lines and no packages", async () => {
    const { qa, order, drum, strap } = await inQa();
    const screen = await getQaScreen(db, qa, { orderId: order.id });

    expect(screen.stageOrder).toBe("PICK_QA_PACK");
    expect(screen.packages).toEqual([]);
    expect(
      screen.lines.map((l) => [l.id, l.orderItemId, l.name, l.quantity, l.verifiedQuantity]),
    ).toEqual([
      [drum.id, drum.id, "Drum", 3, 0],
      [strap.id, strap.id, "Strap", 1, 0],
    ]);
    expect(screen.unmet.map((u) => u.messageKey)).toEqual([
      "errors.workflow.gate.lineNotVerified",
      "errors.workflow.gate.lineNotVerified",
    ]);
  });

  it("a carrier-label order lists no lines", async () => {
    const qa = await createActor(db, ["QA"]);
    const { order } = await createOrder(db, {
      status: "QA",
      claimedById: qa.userId,
      lines: [{ quantity: 1, pickStatus: "PICKED" }],
      packages: [{ items: [{ line: 0, quantity: 1 }] }],
    });
    const screen = await getQaScreen(db, qa, { orderId: order.id });
    expect(screen.stageOrder).toBe("PICK_PACK_QA");
    expect(screen.lines).toEqual([]);
  });

  it("taps a line verified in full and clears it, audited", async () => {
    const { qa, drum } = await inQa();
    const result = await setVerified(db, qa, {
      orderItemId: drum.id,
      verified: true,
      idempotencyKey: key(),
    });
    expect(result.lines[0]).toMatchObject({ verifiedQuantity: 3, verifiedBy: expect.any(String) });
    expect(await lineRow(drum.id)).toMatchObject({
      qaVerifiedQuantity: 3,
      qaVerifiedById: qa.userId,
    });

    await setVerified(db, qa, { orderItemId: drum.id, verified: false, idempotencyKey: key() });
    expect(await lineRow(drum.id)).toMatchObject({
      qaVerifiedQuantity: 0,
      qaVerifiedAt: null,
      qaVerifiedById: null,
    });
    const audits = await db.auditEvent.findMany({
      where: { entityId: drum.id },
      orderBy: { at: "asc" },
    });
    expect(audits.map((a) => a.action)).toEqual(["orderItem.verify", "orderItem.unverify"]);
  });

  it("refuses a line target on a carrier-label order and a line with nothing to verify", async () => {
    const { qa, rush } = await inQa();
    await expect(
      setVerified(db, qa, { orderItemId: rush.id, verified: true, idempotencyKey: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.qa.lineNotVerifiable" });

    const carrierQa = await createActor(db, ["QA"]);
    const carrier = await createOrder(db, {
      status: "QA",
      claimedById: carrierQa.userId,
      lines: [{ quantity: 1, pickStatus: "PICKED" }],
      packages: [{ items: [{ line: 0, quantity: 1 }] }],
    });
    await expect(
      setVerified(db, carrierQa, {
        orderItemId: carrier.items[0]?.id as string,
        verified: true,
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ messageKey: "errors.qa.verifyPackages" });
  });

  it("needs the live claim to verify a line", async () => {
    const { drum } = await inQa();
    const other = await createActor(db, ["QA"]);
    await expect(
      setVerified(db, other, { orderItemId: drum.id, verified: true, idempotencyKey: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.claimRequired" });
  });

  it("scans one unit at a time onto the matching line, by SKU or barcode", async () => {
    const { drum, scan } = await inQa();
    await scan("drum-1");
    expect(await lineRow(drum.id)).toMatchObject({ qaVerifiedQuantity: 1, qaVerifiedAt: null });
    await scan("777");
    const result = await scan("777");
    const done = await lineRow(drum.id);
    expect(done.qaVerifiedQuantity).toBe(3);
    expect(done.qaVerifiedAt).not.toBeNull();
    expect(result.lines[0]?.verifiedQuantity).toBe(3);
  });

  it("a replayed scan counts once", async () => {
    const { drum, scan } = await inQa();
    const id = key();
    await scan("777", id);
    await scan("777", id);
    expect((await lineRow(drum.id)).qaVerifiedQuantity).toBe(1);
  });

  it("refuses a wrong scan and records it as a blocked scan", async () => {
    const { order, strap, scan } = await inQa();
    await scan("STRAP-1");
    await expect(scan("STRAP-1")).rejects.toMatchObject({
      messageKey: "errors.qa.scanLineAlreadyVerified",
    });
    await expect(scan("NOPE-404")).rejects.toMatchObject({
      messageKey: "errors.picking.scanUnknown",
    });
    const misses = await db.scanMiss.findMany({
      where: { orderId: order.id },
      orderBy: { at: "asc" },
    });
    expect(misses.map((m) => [m.stage, m.kind, m.orderItemId])).toEqual([
      ["QA", "ALREADY_DONE", strap.id],
      ["QA", "UNKNOWN_CODE", null],
    ]);
  });

  it("refuses a scan aimed at no package on a carrier-label order", async () => {
    const qa = await createActor(db, ["QA"]);
    const { order } = await createOrder(db, {
      status: "QA",
      claimedById: qa.userId,
      lines: [{ quantity: 1, pickStatus: "PICKED", sku: "JAR-1" }],
      packages: [{ items: [{ line: 0, quantity: 1 }] }],
    });
    await expect(
      scanVerify(db, qa, { orderId: order.id, code: "JAR-1", scanId: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.qa.verifyPackages" });
  });

  it("an open Critical issue on a line shows on it and blocks Complete QA", async () => {
    const { qa, order, drum, strap } = await inQa();
    for (const line of [drum, strap]) {
      await setVerified(db, qa, { orderItemId: line.id, verified: true, idempotencyKey: key() });
    }
    const issue = await reportIssue(db, qa, {
      orderId: order.id,
      orderItemId: drum.id,
      type: "PACKAGING_DAMAGE",
      severity: "CRITICAL",
      description: "Dented drum",
    });

    const screen = await getQaScreen(db, qa, { orderId: order.id });
    expect(screen.lines[0]?.criticalIssueId).toBe(issue.id);
    expect(screen.unmet.map((u) => u.messageKey)).toEqual([
      "errors.workflow.gate.criticalIssueOpen",
    ]);
    await expect(
      completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 3 }),
    ).rejects.toMatchObject({
      messageKey: "errors.workflow.gateFailed",
      unmet: [expect.objectContaining({ messageKey: "errors.workflow.gate.criticalIssueOpen" })],
    });
  });

  it("marks lines whose product needs a lot, with no lots before packing", async () => {
    const { qa, order } = await inQa();
    const screen = await getQaScreen(db, qa, { orderId: order.id });
    expect(screen.lines.map((l) => [l.needsLot, l.lots])).toEqual([
      [false, []],
      [false, []],
    ]);
  });

  it("Complete QA moves to Packing through itemsVerified, buying and fetching nothing", async () => {
    const { qa, order, drum, strap } = await inQa();
    await expect(
      completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 3 }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.gateFailed" });

    for (const line of [drum, strap]) {
      await setVerified(db, qa, { orderItemId: line.id, verified: true, idempotencyKey: key() });
    }
    expect((await getQaScreen(db, qa, { orderId: order.id })).unmet).toEqual([]);
    await completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 3 });

    const after = await orderRow(order.id);
    expect(after).toMatchObject({ status: "PACKING", claimedById: null });
    expect(await db.shippingLabel.count()).toBe(0);
    expect(await db.shippingRate.count()).toBe(0);
    expect(await jobs()).toEqual([]);
  });

  it("the plain stage helper completes QA to Packing as well", async () => {
    const { qa, order, drum, strap } = await inQa();
    for (const line of [drum, strap]) {
      await setVerified(db, qa, { orderItemId: line.id, verified: true, idempotencyKey: key() });
    }
    await completeQa(db, qa, { orderId: order.id, expectedVersion: 3 });
    expect((await orderRow(order.id)).status).toBe("PACKING");
  });

  it("offers completeQa on the order page while the QA user holds the claim", async () => {
    const { qa, order } = await inQa();
    const view = await getOrder(db, qa, { id: order.id });
    expect(view.allowedActions).toContain("completeQa");
  });

  it("the database keeps a line's verified units within its picked units", async () => {
    const { drum } = await inQa();
    await expect(
      db.orderItem.update({ where: { id: drum.id }, data: { qaVerifiedQuantity: 4 } }),
    ).rejects.toThrow(/order_items_qa_verified_quantity_range/);
    await expect(
      db.orderItem.update({ where: { id: drum.id }, data: { qaVerifiedQuantity: -1 } }),
    ).rejects.toThrow(/order_items_qa_verified_quantity_range/);
  });

  it("going back to picking clears the lines' verification", async () => {
    const { qa, order, drum } = await inQa();
    await setVerified(db, qa, { orderItemId: drum.id, verified: true, idempotencyKey: key() });
    const admin = await createActor(db, ["ADMIN"]);
    await forceStatus(db, admin, {
      orderId: order.id,
      expectedVersion: 3,
      to: "PICKING",
      reason: "Recount",
    });
    expect(await lineRow(drum.id)).toMatchObject({
      qaVerifiedQuantity: 0,
      qaVerifiedAt: null,
      qaVerifiedById: null,
    });
  });

  it("a void after line QA keeps the line's verification within what's still picked", async () => {
    const { qa, order, drum } = await inQa();
    await setVerified(db, qa, { orderItemId: drum.id, verified: true, idempotencyKey: key() });
    const admin = await createActor(db, ["ADMIN"]);
    await voidItem(db, admin, {
      orderId: order.id,
      orderItemId: drum.id,
      quantity: 1,
      reason: "Damaged",
    });
    // Two units are left, both already checked: the line stays verified.
    expect(await lineRow(drum.id)).toMatchObject({
      pickedQuantity: 2,
      qaVerifiedQuantity: 2,
      qaVerifiedById: qa.userId,
    });
  });
});

describe("packing after QA", () => {
  it("next-order hands the packer an order arriving from QA, which packs pallets to Ready", async () => {
    const { zone, qa, order, drum, strap } = await inQa();
    for (const line of [drum, strap]) {
      await setVerified(db, qa, { orderItemId: line.id, verified: true, idempotencyKey: key() });
    }
    await completeQaWithLabels(db, qa, { orderId: order.id, expectedVersion: 3 });

    const packer = await createActor(db, ["PACKER"], { zoneIds: [zone.id] });
    const next = await db.$transaction((tx) => lockNextPacking(tx, packer, zone.id, new Date()));
    expect(next).toEqual({ id: order.id });

    const { version } = await orderRow(order.id);
    await db.order.update({
      where: { id: order.id },
      data: { claimedById: packer.userId, claimedAt: new Date() },
    });
    const view = await getPackView(db, packer, { orderId: order.id });
    expect(view.shippingMode).toBe("FREIGHT");

    const { packages } = await addPallet(db, packer, {
      orderId: order.id,
      lengthIn: 48,
      widthIn: 40,
      heightIn: 50,
      weightOz: 9_600,
      idempotencyKey: key(),
    });
    await packRemaining(db, packer, { packageId: packages[0]?.id as string });
    await completePack(db, packer, { orderId: order.id, expectedVersion: version, after: "queue" });

    expect((await orderRow(order.id)).status).toBe("READY");
    expect(await db.shippingRate.count()).toBe(0);
    expect(await jobs()).toEqual([]);
  });
});
