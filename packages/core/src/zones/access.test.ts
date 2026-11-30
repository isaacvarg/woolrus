import type { Db, Zone } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { completePack } from "../packing/complete";
import type { UserActor } from "../permissions";
import { createBatch } from "../picking/batches";
import { completePick } from "../picking/complete";
import { getBatchSuggestions } from "../picking/queries";
import { claim, claimMany, takeOver } from "../workflow/claims";
import { getOrder, listOrders, listQueue, queueCounts } from "../workflow/queries";
import { beginPicking } from "../workflow/service";
import { assertZoneAccess, hasZoneAccess, zonesOf } from "./access";
import { archiveZone, createZone } from "./service";

// SPEC-zones "Zone access" and success criterion 9: without a zone, its queues, counts, next-order
// and claims are FORBIDDEN, while All Orders and the order page still show its orders. A second
// carrier-label zone stands in for any other zone, so these tests don't depend on how a freight
// zone's flow moves orders.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

let keys = 0;
async function annexZone(admin: UserActor, name = "Annex"): Promise<Zone> {
  keys += 1;
  const dto = await createZone(db, admin, {
    idempotencyKey: `access-zone-${String(keys).padStart(4, "0")}`,
    name,
    stageOrder: "PICK_PACK_QA",
    shippingMode: "CARRIER_LABELS",
  });
  return db.zone.findUniqueOrThrow({ where: { id: dto.id } });
}

describe("zone access", () => {
  let admin: UserActor;
  let annex: Zone;
  let standard: string;
  beforeEach(async () => {
    admin = await createActor(db, ["ADMIN"]);
    annex = await annexZone(admin);
    standard = await standardZoneId(db);
  });

  it("gives new users the default zone; Admins and system actors have every zone", async () => {
    const picker = await createActor(db, ["PICKER"]);
    expect((await zonesOf(db, picker)).map((z) => z.name)).toEqual(["Standard"]);
    expect(await hasZoneAccess(db, picker, annex.id)).toBe(false);

    const noRows = await createActor(db, ["ADMIN"], { zoneIds: [] });
    expect((await zonesOf(db, noRows)).map((z) => z.name)).toEqual(["Standard", "Annex"]);
    expect(await hasZoneAccess(db, noRows, annex.id)).toBe(true);
  });

  it("lists only unarchived zones, in position order", async () => {
    const yard = await annexZone(admin, "Yard");
    const picker = await createActor(db, ["PICKER"], { zoneIds: [yard.id, annex.id, standard] });
    expect((await zonesOf(db, picker)).map((z) => z.name)).toEqual(["Standard", "Annex", "Yard"]);

    await db.userZone.deleteMany({ where: { zoneId: yard.id } });
    await archiveZone(db, admin, { id: yard.id });
    expect((await zonesOf(db, admin)).map((z) => z.name)).toEqual(["Standard", "Annex"]);
  });

  it("refuses an unknown zone with NOT_FOUND to Admins, FORBIDDEN to everyone else", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const missing = crypto.randomUUID();
    await expect(assertZoneAccess(db, admin, missing)).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    await expect(assertZoneAccess(db, picker, missing)).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });

  describe("queues and counts", () => {
    it("show only the zone's orders, and refuse a zone the user doesn't have", async () => {
      const picker = await createActor(db, ["PICKER"]);
      const { order: here } = await createOrder(db, { number: "1001" });
      const { order: there } = await createOrder(db, { number: "1002", zoneId: annex.id });

      const page = await listQueue(db, picker, { zoneId: standard, stage: "PENDING" });
      expect(page.rows.map((r) => r.id)).toEqual([here.id]);
      expect((await queueCounts(db, picker, { zoneId: standard })).PENDING).toBe(1);

      await expect(
        listQueue(db, picker, { zoneId: annex.id, stage: "PENDING" }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(queueCounts(db, picker, { zoneId: annex.id })).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });

      // Admins see every zone.
      const annexPage = await listQueue(db, admin, { zoneId: annex.id, stage: "PENDING" });
      expect(annexPage.rows.map((r) => r.id)).toEqual([there.id]);
      expect(await queueCounts(db, admin, { zoneId: annex.id })).toMatchObject({
        PENDING: 1,
        PICKING: 0,
      });
    });

    it("count late orders per zone", async () => {
      await db.settings.upsert({
        where: { id: 1 },
        create: { id: 1, stageSlaMinutes: { PENDING: 60 } },
        update: { stageSlaMinutes: { PENDING: 60 } },
      });
      await createOrder(db, { statusChangedAt: minutesAgo(120) });
      await createOrder(db, { statusChangedAt: minutesAgo(120), zoneId: annex.id });
      await createOrder(db, { statusChangedAt: minutesAgo(130), zoneId: annex.id });

      expect((await queueCounts(db, admin, { zoneId: standard })).late.PENDING).toBe(1);
      expect((await queueCounts(db, admin, { zoneId: annex.id })).late.PENDING).toBe(2);
    });

    it("leave the order page and All Orders showing every zone", async () => {
      const picker = await createActor(db, ["PICKER"]);
      const { order: there } = await createOrder(db, { number: "2002", zoneId: annex.id });
      await createOrder(db, { number: "2001" });

      expect((await getOrder(db, picker, { id: there.id })).zone.name).toBe("Annex");
      const all = await listOrders(db, picker, {});
      expect(all.rows.map((r) => r.number).sort()).toEqual(["2001", "2002"]);
    });

    it("scope suggested batches to the zone", async () => {
      const picker = await createActor(db, ["PICKER"]);
      await createOrder(db, { number: "3001" });
      await createOrder(db, { number: "3002", zoneId: annex.id });

      const { suggestions } = await getBatchSuggestions(db, picker, { zoneId: standard });
      expect(suggestions.flatMap((s) => s.orders.map((o) => o.number))).toEqual(["3001"]);
      await expect(getBatchSuggestions(db, picker, { zoneId: annex.id })).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
    });
  });

  describe("starting and claiming work", () => {
    it("refuses beginPicking in a zone the user doesn't have, and moves nothing", async () => {
      const picker = await createActor(db, ["PICKER"]);
      const { order } = await createOrder(db, { zoneId: annex.id });

      await expect(
        beginPicking(db, picker, { orderId: order.id, expectedVersion: 1 }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await orderRow(order.id)).toMatchObject({ status: "PENDING", claimedById: null });

      await db.userZone.create({ data: { userId: picker.userId, zoneId: annex.id } });
      await beginPicking(db, picker, { orderId: order.id, expectedVersion: 1 });
      expect(await orderRow(order.id)).toMatchObject({
        status: "PICKING",
        claimedById: picker.userId,
      });
    });

    it.each([
      ["PACKING", "PACKER"],
      ["QA", "QA"],
    ] as const)("refuses claims in %s in a zone the user doesn't have", async (status, role) => {
      const worker = await createActor(db, [role]);
      const { order } = await createOrder(db, { status, zoneId: annex.id });
      const input = { orderId: order.id, expectedVersion: 1 };

      await expect(claim(db, worker, input)).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(takeOver(db, worker, { ...input, confirm: true })).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
      await expect(
        claimMany(db, worker, { orders: [{ id: order.id, expectedVersion: 1 }] }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await orderRow(order.id)).toMatchObject({ claimedById: null, version: 1 });

      // Admins work in every zone.
      await claim(db, admin, input);
      expect(await orderRow(order.id)).toMatchObject({ claimedById: admin.userId });
    });

    it("refuses pick-together over orders in a zone the user doesn't have, and moves nothing", async () => {
      const picker = await createActor(db, ["PICKER"]);
      const a = await createOrder(db, { zoneId: annex.id });
      const b = await createOrder(db, { zoneId: annex.id });
      const input = {
        orders: [a, b].map(({ order }) => ({ id: order.id, expectedVersion: 1 })),
        idempotencyKey: crypto.randomUUID(),
      };

      await expect(createBatch(db, picker, input)).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await orderRow(a.order.id)).toMatchObject({ status: "PENDING", claimedById: null });

      await db.userZone.create({ data: { userId: picker.userId, zoneId: annex.id } });
      await createBatch(db, picker, { ...input, idempotencyKey: crypto.randomUUID() });
      expect(await orderRow(a.order.id)).toMatchObject({
        status: "PICKING",
        claimedById: picker.userId,
      });
    });

    it("claims in a zone the user has", async () => {
      const packer = await createActor(db, ["PACKER"], { zoneIds: [annex.id] });
      const { order } = await createOrder(db, { status: "PACKING", zoneId: annex.id });
      await claim(db, packer, { orderId: order.id, expectedVersion: 1 });
      expect(await orderRow(order.id)).toMatchObject({ claimedById: packer.userId });
    });
  });

  describe("next order", () => {
    it("pick: begins the next Pending order of the same zone only", async () => {
      const picker = await createActor(db, ["PICKER"], { zoneIds: [standard, annex.id] });
      const { order } = await createOrder(db, {
        status: "PICKING",
        version: 2,
        claimedById: picker.userId,
        zoneId: annex.id,
        lines: [{ quantity: 1, pickStatus: "PICKED" }],
      });
      // Older and more urgent, but in another zone.
      await createOrder(db, { priority: 5, orderedAt: minutesAgo(60) });
      const { order: sameZone } = await createOrder(db, {
        orderedAt: minutesAgo(5),
        zoneId: annex.id,
      });

      const result = await completePick(db, picker, {
        orderId: order.id,
        expectedVersion: 2,
        after: "next",
      });
      expect(result).toEqual({ nextOrderId: sameZone.id });
    });

    it("pick: refuses next for a zone the user no longer has, and moves nothing", async () => {
      const picker = await createActor(db, ["PICKER"], { zoneIds: [annex.id] });
      const { order } = await createOrder(db, {
        status: "PICKING",
        version: 2,
        claimedById: picker.userId,
        zoneId: annex.id,
        lines: [{ quantity: 1, pickStatus: "PICKED" }],
      });
      await createOrder(db, { zoneId: annex.id });
      await db.userZone.deleteMany({ where: { userId: picker.userId } });

      await expect(
        completePick(db, picker, { orderId: order.id, expectedVersion: 2, after: "next" }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await orderRow(order.id)).toMatchObject({ status: "PICKING" });
    });

    it("pack: claims the next Packing order of the same zone only", async () => {
      await db.settings.upsert({
        where: { id: 1 },
        create: { id: 1, packCheckWeightStale: "OFF" },
        update: { packCheckWeightStale: "OFF" },
      });
      const packer = await createActor(db, ["PACKER"], { zoneIds: [standard, annex.id] });
      const { order } = await createOrder(db, {
        status: "PACKING",
        version: 3,
        claimedById: packer.userId,
        zoneId: annex.id,
        lines: [{ quantity: 2, pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 2 }], weightOz: 36 }],
      });
      await createOrder(db, { status: "PACKING", orderedAt: minutesAgo(60) });
      const { order: sameZone } = await createOrder(db, {
        status: "PACKING",
        orderedAt: minutesAgo(5),
        zoneId: annex.id,
      });

      const result = await completePack(db, packer, {
        orderId: order.id,
        expectedVersion: 3,
        after: "next",
      });
      expect(result).toEqual({ nextOrderId: sameZone.id });

      // Without the zone, next is refused and the order stays in Packing.
      const { order: another } = await createOrder(db, {
        status: "PACKING",
        version: 3,
        claimedById: packer.userId,
        zoneId: annex.id,
        lines: [{ quantity: 2, pickStatus: "PICKED" }],
        packages: [{ items: [{ line: 0, quantity: 2 }], weightOz: 36 }],
      });
      await db.userZone.deleteMany({ where: { userId: packer.userId, zoneId: annex.id } });
      await expect(
        completePack(db, packer, { orderId: another.id, expectedVersion: 3, after: "next" }),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      expect(await orderRow(another.id)).toMatchObject({ status: "PACKING" });
    });
  });
});
