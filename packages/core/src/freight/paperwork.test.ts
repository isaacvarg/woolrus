import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder, type OrderSpec } from "../../test/factories";
import { addPallet, deletePackage, setPackageBox, setWeight } from "../packing/service";
import type { UserActor } from "../permissions";
import { updateSettings } from "../settings/service";
import { getPlacards, listPaperwork, markPaperworkPrinted } from "./paperwork";

// SPEC-freight "Pallet paperwork" (#248): Admin and QA print each freight order's invoice and
// placards. The list shows orders with saved pallets until both are printed, and a pallet change
// brings an order back.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const key = () => crypto.randomUUID();
const forbidden = { kind: "FORBIDDEN" };

const freightZone = () =>
  db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });

/** A freight order in Packing with `pallets` saved pallets, and a QA user in its zone. */
async function withPallets(pallets = 2, spec: OrderSpec = {}) {
  const zone = await freightZone();
  const qa = await createActor(db, ["QA"], { zoneIds: [zone.id] });
  const packer = await createActor(db, ["PACKER"], { zoneIds: [zone.id] });
  const built = await createOrder(db, {
    zoneId: zone.id,
    status: "PACKING",
    version: 2,
    claimedById: packer.userId,
    customerName: "Maria Lopez",
    lines: [{ quantity: 4, pickStatus: "PICKED" }],
    packages: Array.from({ length: pallets }, () => ({ pallet: true, weightOz: 6400 })),
    ...spec,
  });
  return { zone, qa, packer, ...built };
}

const pending = (actor: UserActor, zoneId: string) =>
  listPaperwork(db, actor, { zoneId, tab: "pending" });
const printed = (actor: UserActor, zoneId: string) =>
  listPaperwork(db, actor, { zoneId, tab: "printed" });

/** Prints everything the order has, as the Together button does. */
async function printAll(actor: UserActor, orderId: string) {
  const live = await db.package.findMany({
    where: { orderId, discardedAt: null, kind: "PALLET" },
    orderBy: { number: "asc" },
  });
  return markPaperworkPrinted(db, actor, {
    orderId,
    placards: live.map((p) => p.id),
    invoice: true,
  });
}

describe("the Pallet paperwork list", () => {
  it("shows freight orders with saved pallets, with each pallet's n of N, size and weight", async () => {
    const { zone, qa, order } = await withPallets(2);
    const list = await pending(qa, zone.id);

    expect(list.printTogether).toBe(true);
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]).toMatchObject({
      orderId: order.id,
      number: order.number,
      customerName: "Maria Lopez",
      city: "Austin",
      state: "TX",
      invoicePrintedAt: null,
      lastPrintedAt: null,
    });
    expect(list.rows[0]?.pallets).toEqual([
      expect.objectContaining({
        position: 1,
        lengthIn: 48,
        weightOz: 6400,
        placardPrintedAt: null,
      }),
      expect.objectContaining({
        position: 2,
        lengthIn: 48,
        weightOz: 6400,
        placardPrintedAt: null,
      }),
    ]);
    expect((await printed(qa, zone.id)).rows).toEqual([]);
  });

  it("leaves out orders without pallets, other zones, and cancelled orders", async () => {
    const { zone, qa } = await withPallets(1, { status: "CANCELLED", claimedById: null });
    await createOrder(db, { zoneId: zone.id, status: "PICKING" });
    await createOrder(db, { status: "PACKING", packages: [{}] });

    expect((await pending(qa, zone.id)).rows).toEqual([]);
  });

  it("follows the print-together setting", async () => {
    const { zone, qa } = await withPallets(1);
    const admin = await createActor(db, ["ADMIN"]);
    await updateSettings(db, admin, { freightPrintTogether: false });

    expect((await pending(qa, zone.id)).printTogether).toBe(false);
  });

  it("moves an order to Printed once its placards and invoice are both printed", async () => {
    const { zone, qa, order, packages } = await withPallets(2);

    await markPaperworkPrinted(db, qa, {
      orderId: order.id,
      placards: packages.map((p) => p.id),
    });
    // Placards alone: the invoice is still waiting.
    expect((await pending(qa, zone.id)).rows).toHaveLength(1);

    await markPaperworkPrinted(db, qa, { orderId: order.id, invoice: true });
    expect((await pending(qa, zone.id)).rows).toEqual([]);
    const done = await printed(qa, zone.id);
    expect(done.rows).toHaveLength(1);
    expect(done.rows[0]?.invoicePrintedAt).toBeInstanceOf(Date);
    expect(done.rows[0]?.lastPrintedAt).toBeInstanceOf(Date);
    expect(done.rows[0]?.printedBy).toBe("Test User");
    expect(done.rows[0]?.pallets.every((p) => p.placardPrintedAt instanceof Date)).toBe(true);
  });

  it("is for Admin and QA in the zone only", async () => {
    const { zone, packer } = await withPallets(1);
    const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });
    const admin = await createActor(db, ["ADMIN"], { zoneIds: [zone.id] });
    const outsider = await createActor(db, ["QA"]);

    await expect(pending(admin, zone.id)).resolves.toMatchObject({ rows: [expect.anything()] });
    await expect(pending(scheduler, zone.id)).rejects.toMatchObject(forbidden);
    await expect(pending(packer, zone.id)).rejects.toMatchObject(forbidden);
    await expect(pending(outsider, zone.id)).rejects.toMatchObject(forbidden);
  });
});

describe("marking paperwork printed", () => {
  it("stamps the pallets and the order, and audits it", async () => {
    const { qa, order, packages } = await withPallets(2);
    const now = new Date("2026-11-25T15:00:00Z");

    await printAll(qa, order.id);
    await markPaperworkPrinted(
      db,
      qa,
      { orderId: order.id, placards: packages.map((p) => p.id), invoice: true },
      { now },
    );

    const pallets = await db.package.findMany({ where: { orderId: order.id } });
    expect(pallets.map((p) => p.placardPrintedAt)).toEqual([now, now]);
    const paperwork = await db.freightPaperwork.findUniqueOrThrow({ where: { orderId: order.id } });
    expect(paperwork).toMatchObject({ invoicePrintedAt: now, printedById: qa.userId });

    const audits = await db.auditEvent.findMany({
      where: { entityType: "FreightPaperwork", orderId: order.id },
      orderBy: { at: "asc" },
    });
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      action: "freightPaperwork.print",
      actorId: qa.userId,
      after: { placards: packages.map((p) => p.id), invoice: true },
    });
  });

  it("refuses placards for pallets that no longer match the order's", async () => {
    const { qa, order, packages } = await withPallets(2);
    const [first] = packages;
    if (!first) throw new Error("no pallet");

    await expect(
      markPaperworkPrinted(db, qa, { orderId: order.id, placards: [first.id] }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.palletsChanged" });
    expect((await db.package.findMany({ where: { placardPrintedAt: { not: null } } })).length).toBe(
      0,
    );
  });

  it("refuses a non-freight order", async () => {
    const qa = await createActor(db, ["QA"]);
    const { order, packages } = await createOrder(db, { status: "PACKING", packages: [{}] });

    await expect(
      markPaperworkPrinted(db, qa, { orderId: order.id, placards: packages.map((p) => p.id) }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.notFreight" });
  });

  it("is forbidden to Schedulers, packers and users outside the zone", async () => {
    const { zone, packer, order } = await withPallets(1);
    const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });
    const outsider = await createActor(db, ["QA"]);

    for (const actor of [scheduler, packer, outsider]) {
      await expect(
        markPaperworkPrinted(db, actor, { orderId: order.id, invoice: true }),
      ).rejects.toMatchObject(forbidden);
    }
  });
});

describe("a pallet change brings the order back", () => {
  it("adding a pallet clears every placard (the N changed)", async () => {
    const { zone, qa, packer, order } = await withPallets(2);
    await printAll(qa, order.id);
    expect((await pending(qa, zone.id)).rows).toEqual([]);

    await addPallet(db, packer, {
      orderId: order.id,
      lengthIn: 48,
      widthIn: 40,
      heightIn: 30,
      weightOz: 3200,
      idempotencyKey: key(),
    });

    const [row] = (await pending(qa, zone.id)).rows;
    expect(row?.pallets.map((p) => [p.position, p.placardPrintedAt])).toEqual([
      [1, null],
      [2, null],
      [3, null],
    ]);
    // The invoice doesn't change with the pallets.
    expect(row?.invoicePrintedAt).toBeInstanceOf(Date);
  });

  it("removing a pallet clears the rest, which renumber", async () => {
    const { zone, qa, packer, order, packages } = await withPallets(3);
    await printAll(qa, order.id);

    await deletePackage(db, packer, { packageId: packages[0]?.id ?? "" });

    const [row] = (await pending(qa, zone.id)).rows;
    expect(row?.pallets.map((p) => [p.position, p.placardPrintedAt])).toEqual([
      [1, null],
      [2, null],
    ]);
  });

  it("resizing or reweighing a pallet clears only its placard", async () => {
    const { zone, qa, packer, order, packages } = await withPallets(2);
    const [first, second] = packages;
    if (!first || !second) throw new Error("no pallets");
    await printAll(qa, order.id);

    await setPackageBox(db, packer, {
      packageId: first.id,
      box: { lengthIn: 48, widthIn: 40, heightIn: 60 },
    });
    let [row] = (await pending(qa, zone.id)).rows;
    expect(row?.pallets.map((p) => p.placardPrintedAt === null)).toEqual([true, false]);

    await printAll(qa, order.id);
    await setWeight(db, packer, { packageId: second.id, weightOz: 7000 });
    [row] = (await pending(qa, zone.id)).rows;
    expect(row?.pallets.map((p) => p.placardPrintedAt === null)).toEqual([false, true]);
  });
});

describe("placards", () => {
  it("has one page per live pallet with the order's customer and ship-to", async () => {
    const { qa, order } = await withPallets(2);
    const placards = await getPlacards(db, qa, { orderId: order.id });

    expect(placards).toMatchObject({
      orderId: order.id,
      number: order.number,
      customerName: "Maria Lopez",
      company: null,
      city: "Austin",
      state: "TX",
    });
    expect(placards.pallets.map((p) => p.position)).toEqual([1, 2]);
    expect(placards.pallets[0]).toMatchObject({ lengthIn: 48, widthIn: 40, heightIn: 50 });
  });

  it("is forbidden to Schedulers and packers", async () => {
    const { zone, packer, order } = await withPallets(1);
    const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });

    await expect(getPlacards(db, scheduler, { orderId: order.id })).rejects.toMatchObject(
      forbidden,
    );
    await expect(getPlacards(db, packer, { orderId: order.id })).rejects.toMatchObject(forbidden);
  });
});
