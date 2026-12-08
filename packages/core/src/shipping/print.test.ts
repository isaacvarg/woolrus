import { CreateLabelPrintInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { coverBoxes } from "../../test/label-links";
import { createMemoryStorage } from "../adapters/storage/memory";
import { AppError } from "../errors";
import { createLabelPrint, labelPrintPdf, orderPrintableLabels, PRINT_TTL_MS } from "./print";

// Print and reprint (SPEC-shipping "Print", success criterion 1).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const storage = createMemoryStorage();

/**
 * A stored label PDF whose page width is `marker`, so the merge order can be read back. A label
 * covering several boxes has a page per box: `marker`, `marker + 1`, ….
 */
async function storeLabel(labelId: string, marker: number, pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([marker + i, 432]);
  const key = `labels/${labelId}.pdf`;
  await storage.put(key, await doc.save(), "application/pdf");
  await db.shippingLabel.update({ where: { id: labelId }, data: { storageKey: key } });
}

/** An order with one ACTIVE, stored label per package. */
async function orderWithLabels(
  status: "READY" | "COMPLETED",
  markers: number[],
  statusChangedAt = new Date(),
) {
  const built = await createOrder(db, {
    status,
    statusChangedAt,
    packages: markers.map(() => ({ label: "ACTIVE" as const })),
  });
  const labels = await db.shippingLabel.findMany({
    where: { package: { orderId: built.order.id } },
    orderBy: { package: { number: "asc" } },
  });
  for (const [i, label] of labels.entries()) await storeLabel(label.id, markers[i] as number);
  return { order: built.order, labels };
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const widths = async (bytes: Uint8Array) =>
  (await PDFDocument.load(bytes)).getPages().map((p) => p.getWidth());
const key = () => `print-${crypto.randomUUID()}`;

describe("createLabelPrint", () => {
  it("merges orders by when QA finished, then package order, counting each label, changing nothing else", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101, 102], minutesAgo(30));
    const b = await orderWithLabels("READY", [201], minutesAgo(10));
    const before = await db.order.findUniqueOrThrow({ where: { id: a.order.id } });

    // Selected newest first: the print still follows the line, oldest QA first.
    const { printId, labelCount } = await createLabelPrint(db, shipper, {
      orderIds: [b.order.id, a.order.id],
      idempotencyKey: key(),
    });
    expect(labelCount).toBe(3);
    expect(await widths(await labelPrintPdf(db, shipper, storage, printId))).toEqual([
      101, 102, 201,
    ]);

    const counts = await db.shippingLabel.findMany({
      select: { printCount: true, lastPrintedAt: true },
    });
    expect(counts.every((l) => l.printCount === 1 && l.lastPrintedAt)).toBe(true);
    const after = await db.order.findUniqueOrThrow({ where: { id: a.order.id } });
    expect([after.status, after.version]).toEqual([before.status, before.version]);
    expect(await db.auditEvent.count({ where: { action: "label.print" } })).toBe(2);
  });

  it("prints newest QA first when the Ready order is set so, and a Completed order by its Ready time (#277)", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101], minutesAgo(30));
    const b = await orderWithLabels("READY", [201], minutesAgo(10));
    // Shipped since: its Ready time is in its history, not its status time.
    const c = await orderWithLabels("COMPLETED", [301], minutesAgo(1));
    await db.orderStageEvent.create({
      data: { orderId: c.order.id, fromStatus: "QA", toStatus: "READY", at: minutesAgo(20) },
    });
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, readyQueueOrder: "NEWEST_FIRST" },
      update: { readyQueueOrder: "NEWEST_FIRST" },
    });

    const { printId } = await createLabelPrint(db, shipper, {
      orderIds: [a.order.id, c.order.id, b.order.id],
      idempotencyKey: key(),
    });
    expect(await widths(await labelPrintPdf(db, shipper, storage, printId))).toEqual([
      201, 301, 101,
    ]);
  });

  it("reprints one label, and a Completed order's labels", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101, 102]);
    const second = a.labels[1]?.id as string;
    const one = await createLabelPrint(db, shipper, { labelIds: [second], idempotencyKey: key() });
    expect(await widths(await labelPrintPdf(db, shipper, storage, one.printId))).toEqual([102]);
    expect(
      (await orderPrintableLabels(db, shipper, { orderId: a.order.id })).map((l) => l.printCount),
    ).toEqual([0, 1]);

    const done = await orderWithLabels("COMPLETED", [301]);
    const again = await createLabelPrint(db, shipper, {
      orderIds: [done.order.id],
      idempotencyKey: key(),
    });
    expect(again.labelCount).toBe(1);
  });

  it("counts a replayed request once", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101]);
    const input = { orderIds: [a.order.id], idempotencyKey: key() };
    const first = await createLabelPrint(db, shipper, input);
    expect(await createLabelPrint(db, shipper, input)).toEqual(first);
    expect((await db.shippingLabel.findFirstOrThrow()).printCount).toBe(1);
  });

  it("refuses orders that aren't Ready or Completed, and labels that aren't active", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const qa = await orderWithLabels("QA" as "READY", [101]);
    await expect(
      createLabelPrint(db, shipper, { orderIds: [qa.order.id], idempotencyKey: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.shipping.notPrintable" });

    const ready = await orderWithLabels("READY", [101]);
    await db.shippingLabel.update({
      where: { id: ready.labels[0]?.id },
      data: { status: "VOIDED" },
    });
    await expect(
      createLabelPrint(db, shipper, {
        labelIds: [ready.labels[0]?.id as string],
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ messageKey: "errors.shipping.notPrintable" });
    await expect(
      createLabelPrint(db, shipper, { orderIds: [ready.order.id], idempotencyKey: key() }),
    ).rejects.toMatchObject({ messageKey: "errors.shipping.notPrintable" });
  });

  it("allows QA and Admin; refuses a Picker", async () => {
    const a = await orderWithLabels("READY", [101]);
    for (const role of ["QA", "ADMIN"] as const) {
      const actor = await createActor(db, [role]);
      await expect(
        createLabelPrint(db, actor, { orderIds: [a.order.id], idempotencyKey: key() }),
      ).resolves.toMatchObject({ labelCount: 1 });
    }
    const picker = await createActor(db, ["PICKER"]);
    await expect(
      createLabelPrint(db, picker, { orderIds: [a.order.id], idempotencyKey: key() }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(
      await orderPrintableLabels(db, await createActor(db, ["SHIPPER"]), { orderId: a.order.id }),
    ).toHaveLength(1);
    await expect(orderPrintableLabels(db, picker, { orderId: a.order.id })).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it("takes exactly one of orderIds and labelIds", () => {
    const id = crypto.randomUUID();
    const base = { idempotencyKey: "abcdefgh" };
    expect(CreateLabelPrintInput.safeParse({ ...base }).success).toBe(false);
    expect(
      CreateLabelPrintInput.safeParse({ ...base, orderIds: [id], labelIds: [id] }).success,
    ).toBe(false);
    expect(CreateLabelPrintInput.safeParse({ ...base, orderIds: [id] }).success).toBe(true);
  });
});

describe("labelPrintPdf", () => {
  it("is 404 for someone else's print and for one over 24 hours old", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const other = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101]);
    const now = new Date();
    const { printId } = await createLabelPrint(
      db,
      shipper,
      { orderIds: [a.order.id], idempotencyKey: key() },
      { now },
    );
    await expect(labelPrintPdf(db, other, storage, printId, { now })).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    const late = new Date(now.getTime() + PRINT_TTL_MS + 1000);
    await expect(labelPrintPdf(db, shipper, storage, printId, { now: late })).rejects.toMatchObject(
      {
        kind: "NOT_FOUND",
      },
    );
    await expect(
      labelPrintPdf(db, shipper, storage, crypto.randomUUID(), { now }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    await expect(labelPrintPdf(db, shipper, storage, printId, { now })).resolves.toBeInstanceOf(
      Uint8Array,
    );
  });
});

describe("Ready queue print columns", () => {
  it("shows packages, service and Not printed / Partly printed / Printed N×", async () => {
    const { listQueue } = await import("../workflow/queries");
    const shipper = await createActor(db, ["SHIPPER"]);
    const a = await orderWithLabels("READY", [101, 102]);
    const row = async () =>
      (
        await listQueue(db, shipper, { zoneId: await standardZoneId(db), stage: "READY" })
      ).rows.find((r) => r.id === a.order.id);

    expect(await row()).toMatchObject({
      packageCount: 2,
      shippingSummary: "usps_ground_advantage",
      printState: { kind: "none" },
    });
    await createLabelPrint(db, shipper, {
      labelIds: [a.labels[0]?.id as string],
      idempotencyKey: key(),
    });
    expect((await row())?.printState).toEqual({ kind: "partial" });
    await createLabelPrint(db, shipper, { orderIds: [a.order.id], idempotencyKey: key() });
    expect((await row())?.printState).toEqual({ kind: "printed", times: 1 });
    await createLabelPrint(db, shipper, { orderIds: [a.order.id], idempotencyKey: key() });
    expect((await row())?.printState).toEqual({ kind: "printed", times: 2 });
  });
});

describe("labels covering several boxes (SPEC-shipment-plans)", () => {
  /**
   * Boxes 1–3: box 2 has its own label (marker 200); box 3's label also covers box 1 (markers 130
   * and 131, a page per box).
   */
  async function sharedOrder() {
    const built = await createOrder(db, {
      status: "READY",
      packages: [{}, { label: "ACTIVE" }, { label: "ACTIVE" }],
    });
    const [, two, three] = built.packages;
    const own = await db.shippingLabel.findFirstOrThrow({ where: { packageId: two?.id } });
    const shared = await db.shippingLabel.findFirstOrThrow({ where: { packageId: three?.id } });
    await db.shippingLabel.update({ where: { id: shared.id }, data: { trackingNumber: "1Z3" } });
    await coverBoxes(db, shared.id, [built.packages[0]?.id as string], ["1Z1"]);
    await storeLabel(own.id, 200);
    await storeLabel(shared.id, 130, 2);
    return { order: built.order, own, shared };
  }

  it("prints a shared label whole and once, sorted by its first box", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const { order, own, shared } = await sharedOrder();

    const { printId, labelCount } = await createLabelPrint(db, shipper, {
      orderIds: [order.id],
      idempotencyKey: key(),
    });
    expect(labelCount).toBe(2);
    expect(await widths(await labelPrintPdf(db, shipper, storage, printId))).toEqual([
      130, 131, 200,
    ]);
    expect(
      (await orderPrintableLabels(db, shipper, { orderId: order.id })).map((l) => [
        l.id,
        l.packageNumber,
        l.printCount,
      ]),
    ).toEqual([
      [shared.id, 1, 1],
      [own.id, 2, 1],
    ]);
  });

  it("lists each label's boxes with their tracking numbers", async () => {
    const shipper = await createActor(db, ["SHIPPER"]);
    const { order, own } = await sharedOrder();

    const labels = await orderPrintableLabels(db, shipper, { orderId: order.id });

    expect(labels.map((l) => [l.packageNumbers, l.packages])).toEqual([
      [
        [1, 3],
        [
          { number: 1, trackingNumber: "1Z1" },
          { number: 3, trackingNumber: "1Z3" },
        ],
      ],
      [[2], [{ number: 2, trackingNumber: own.trackingNumber }]],
    ]);
  });

  it("counts the Ready queue's print state per label", async () => {
    const { listQueue } = await import("../workflow/queries");
    const shipper = await createActor(db, ["SHIPPER"]);
    const { order, shared } = await sharedOrder();
    const row = async () =>
      (
        await listQueue(db, shipper, { zoneId: await standardZoneId(db), stage: "READY" })
      ).rows.find((r) => r.id === order.id);

    await createLabelPrint(db, shipper, { labelIds: [shared.id], idempotencyKey: key() });
    expect(await row()).toMatchObject({ packageCount: 3, printState: { kind: "partial" } });
    await createLabelPrint(db, shipper, { orderIds: [order.id], idempotencyKey: key() });
    expect((await row())?.printState).toEqual({ kind: "printed", times: 1 });
  });
});
