import type { Db, OrderItem } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { combineOrders } from "../combine/combine";
import { getCombinedOrder } from "../combine/view";
import { queues } from "../jobs";
import { createTextNote } from "../notes/service";
import type { Actor } from "../permissions";
import { getOrder } from "../workflow/queries";
import { runReresolveJob } from "./jobs";
import { resolvableLineIds } from "./resolvable";
import { resolveLines } from "./resolve";
import { archiveKit, createKit, restoreKit, updateKit } from "./service";

// SPEC-kits "Which lines can change" and "Re-resolution (`kits/jobs.ts`)", success criterion 6
// (ticket #303).

const db: Db = testDb();
afterAll(() => db.$disconnect());

let admin: Actor;
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;
  admin = await createActor(db, ["ADMIN"]);
});

let n = 0;
const nextKey = () => `reresolve-key-${String(++n).padStart(8, "0")}`;

async function product(name: string, sku: string, priceCents: number) {
  return db.product.create({
    data: {
      wooProductId: 900_000 + ++n,
      type: "simple",
      name,
      sku,
      priceCents,
      physical: true,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

/** The 4-pack and the gallon, and no kit yet. */
async function products() {
  const pack = await product("4 Pack 8lb Gallons", "BASE1548F", 21996);
  const gallon = await product("Gallon", "BASE1548G", 5499);
  const quart = await product("Quart", "BASE1548Q", 1599);
  return { pack, gallon, quart };
}

/** A pending order with 2 × the pack, resolved as at import. */
async function packOrder(pack: { id: string; name: string; sku: string | null }) {
  const built = await createOrder(db, {
    lines: [
      { sameAs: { productId: pack.id, variationId: null, name: pack.name, sku: pack.sku } },
      { name: "Soap" },
    ],
  });
  const soldAs = built.items[0] as OrderItem;
  await db.orderItem.update({ where: { id: soldAs.id }, data: { quantity: 2 } });
  await resolveLines(db, built.order.id, { now: new Date() });
  return { order: built.order, soldAsId: soldAs.id, soapId: (built.items[1] as OrderItem).id };
}

const componentsOf = (soldAsId: string) =>
  db.orderItem.findMany({
    where: { soldAsId },
    orderBy: { createdAt: "asc" },
    select: { id: true, productId: true, quantity: true },
  });

const jobs = () =>
  db.$queryRaw<{ kitId: string }[]>`
    SELECT data->>'kitId' AS "kitId" FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;

const createPackKit = (pack: { id: string }, gallon: { id: string }) =>
  createKit(db, admin, {
    idempotencyKey: nextKey(),
    name: "4 Pack 8lb Gallons",
    source: { productId: pack.id, variationId: null },
    components: [{ productId: gallon.id, variationId: null, quantity: 4 }],
  });

const lineOf = async (orderId: string, lineId: string) => {
  const view = await getOrder(db, admin, { id: orderId });
  return view.lines.find((l) => l.id === lineId);
};

describe("kits.reresolve after creating a kit (SC 6)", () => {
  it("updates every untouched order with the source, and leaves a picked one unchanged but out of date", async () => {
    const { pack, gallon } = await products();
    const untouched = await packOrder(pack);
    const alsoUntouched = await packOrder(pack);
    const picked = await packOrder(pack);
    await db.orderItem.update({
      where: { id: picked.soldAsId },
      data: { pickStatus: "PICKED", pickedQuantity: 2, pickedAt: new Date() },
    });

    const kit = await createPackKit(pack, gallon);
    expect(await jobs()).toEqual([{ kitId: kit.id }]);
    const result = await runReresolveJob(db, { kitId: kit.id });

    expect(result).toEqual({ orders: 3, updated: 2, failed: 0 });
    for (const o of [untouched, alsoUntouched]) {
      expect(await componentsOf(o.soldAsId)).toMatchObject([{ productId: gallon.id, quantity: 8 }]);
      expect(await db.orderItem.findUnique({ where: { id: o.soldAsId } })).toMatchObject({
        kitId: kit.id,
        kitVersion: 1,
        kitResolution: "AUTO",
      });
      expect((await db.order.findUniqueOrThrow({ where: { id: o.order.id } })).version).toBe(
        o.order.version + 1,
      );
      expect(await lineOf(o.order.id, o.soldAsId)).toMatchObject({ kitOutOfDate: null });
    }
    expect(await componentsOf(picked.soldAsId)).toEqual([]);
    expect(await lineOf(picked.order.id, picked.soldAsId)).toMatchObject({
      kit: null,
      kitOutOfDate: "newKit",
    });
    // The audit row is the order's history entry.
    expect(
      await db.auditEvent.count({
        where: { orderId: untouched.order.id, action: "orderItem.kitResolve" },
      }),
    ).toBe(1);
  });

  it("writes nothing the second time", async () => {
    const { pack, gallon } = await products();
    const order = await packOrder(pack);
    const kit = await createPackKit(pack, gallon);
    await runReresolveJob(db, { kitId: kit.id });
    const before = await db.orderItem.findMany({ where: { orderId: order.order.id } });
    const version = (await db.order.findUniqueOrThrow({ where: { id: order.order.id } })).version;

    expect(await runReresolveJob(db, { kitId: kit.id })).toEqual({
      orders: 1,
      updated: 0,
      failed: 0,
    });
    expect(await db.orderItem.findMany({ where: { orderId: order.order.id } })).toEqual(before);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.order.id } })).version).toBe(
      version,
    );
  });

  it("leaves orders past Pending, and orders with a live claim, alone", async () => {
    const { pack, gallon } = await products();
    const picking = await packOrder(pack);
    await db.order.update({ where: { id: picking.order.id }, data: { status: "PICKING" } });
    const claimed = await packOrder(pack);
    const picker = await createActor(db, ["PICKER"]);
    await db.order.update({
      where: { id: claimed.order.id },
      data: { claimedById: picker.userId, claimedAt: new Date() },
    });

    const kit = await createPackKit(pack, gallon);
    await runReresolveJob(db, { kitId: kit.id });

    expect(await componentsOf(picking.soldAsId)).toEqual([]);
    expect(await componentsOf(claimed.soldAsId)).toEqual([]);
  });
});

describe("which lines can change", () => {
  it("re-resolves despite an order note, and not when a component has a note", async () => {
    const { pack, gallon, quart } = await products();
    const kit = await createPackKit(pack, gallon);
    const noted = await packOrder(pack);
    const componentNoted = await packOrder(pack);
    await createTextNote(db, admin, { orderId: noted.order.id, content: "Call first" });
    await createTextNote(db, admin, {
      orderId: noted.order.id,
      orderItemId: noted.soapId,
      content: "Wrap",
    });
    const [gallons] = await componentsOf(componentNoted.soldAsId);
    await createTextNote(db, admin, {
      orderId: componentNoted.order.id,
      orderItemId: gallons?.id,
      content: "Dented",
    });

    const edited = await updateKit(db, admin, {
      id: kit.id,
      expectedRevision: kit.revision,
      name: kit.name,
      source: { productId: pack.id, variationId: null },
      components: [{ productId: quart.id, variationId: null, quantity: 16 }],
    });
    await runReresolveJob(db, { kitId: kit.id });

    expect(edited.version).toBe(2);
    expect(await componentsOf(noted.soldAsId)).toMatchObject([
      { productId: quart.id, quantity: 32 },
    ]);
    expect(await componentsOf(componentNoted.soldAsId)).toMatchObject([
      { id: gallons?.id, productId: gallon.id, quantity: 8 },
    ]);
    expect(await lineOf(componentNoted.order.id, componentNoted.soldAsId)).toMatchObject({
      kit: { id: kit.id, version: 1, outOfDate: true },
      kitOutOfDate: "newVersion",
    });
  });

  it("counts picks, packs, QA, voids, issues and notes on the line or its components", async () => {
    const { pack, gallon } = await products();
    await createPackKit(pack, gallon);
    const order = await packOrder(pack);
    const [gallons] = await componentsOf(order.soldAsId);
    const now = new Date();
    expect(await resolvableLineIds(db, order.order.id, now)).toEqual(
      new Set([order.soldAsId, order.soapId]),
    );

    await db.orderItem.update({
      where: { id: gallons?.id },
      data: { qaVerifiedQuantity: 0, pickStatus: "OUT_OF_STOCK" },
    });
    expect(await resolvableLineIds(db, order.order.id, now)).toEqual(new Set([order.soapId]));
    await db.orderItem.update({ where: { id: gallons?.id }, data: { pickStatus: "PENDING" } });
    await db.itemVoid.create({
      data: {
        orderId: order.order.id,
        orderItemId: order.soapId,
        quantity: 1,
        reason: "test",
        stage: "PICKING",
        undoneAt: new Date(),
      },
    });
    // An undone void is still a trace of work.
    expect(await resolvableLineIds(db, order.order.id, now)).toEqual(new Set([order.soldAsId]));
  });
});

describe("kit edits that don't change what orders resolve to", () => {
  it("enqueues nothing for a rename", async () => {
    const { pack, gallon } = await products();
    const kit = await createPackKit(pack, gallon);
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;

    await updateKit(db, admin, {
      id: kit.id,
      expectedRevision: kit.revision,
      name: "Four gallons",
      source: { productId: pack.id, variationId: null },
      components: [{ productId: gallon.id, variationId: null, quantity: 4 }],
    });

    expect(await jobs()).toEqual([]);
  });
});

describe("archiving and restoring", () => {
  it("makes untouched lines plain again, marks worked ones archived, and restores them", async () => {
    const { pack, gallon } = await products();
    const kit = await createPackKit(pack, gallon);
    const untouched = await packOrder(pack);
    const worked = await packOrder(pack);
    const [gallons] = await componentsOf(worked.soldAsId);
    await db.orderItem.update({
      where: { id: gallons?.id },
      data: { pickStatus: "PICKED", pickedQuantity: 8, pickedAt: new Date() },
    });

    await archiveKit(db, admin, { id: kit.id });
    await runReresolveJob(db, { kitId: kit.id });

    expect(await componentsOf(untouched.soldAsId)).toEqual([]);
    expect(await lineOf(untouched.order.id, untouched.soldAsId)).toMatchObject({
      kit: null,
      kitOutOfDate: null,
    });
    expect(await componentsOf(worked.soldAsId)).toHaveLength(1);
    expect(await lineOf(worked.order.id, worked.soldAsId)).toMatchObject({
      kit: { outOfDate: true },
      kitOutOfDate: "archived",
    });

    await restoreKit(db, admin, { id: kit.id });
    await runReresolveJob(db, { kitId: kit.id });

    expect(await componentsOf(untouched.soldAsId)).toMatchObject([{ quantity: 8 }]);
    expect(await lineOf(worked.order.id, worked.soldAsId)).toMatchObject({ kitOutOfDate: null });
    expect((await jobs()).map((j) => j.kitId)).toEqual([kit.id, kit.id, kit.id]);
  });
});

describe("combined orders", () => {
  it("re-resolves a member under the group's lock and makes the group's screens stale", async () => {
    const { pack, gallon } = await products();
    const lead = await packOrder(pack);
    const member = await packOrder(pack);
    const group = await combineOrders(db, admin, {
      orders: [lead.order, member.order].map((o) => ({ id: o.id, expectedVersion: o.version })),
      reason: "Same address",
    });
    const groupVersion = (await db.orderGroup.findUniqueOrThrow({ where: { id: group.id } }))
      .version;

    const kit = await createPackKit(pack, gallon);
    expect(await runReresolveJob(db, { kitId: kit.id })).toMatchObject({ updated: 2 });

    expect(await componentsOf(member.soldAsId)).toMatchObject([{ quantity: 8 }]);
    expect((await db.orderGroup.findUniqueOrThrow({ where: { id: group.id } })).version).toBe(
      groupVersion + 2,
    );
    const view = await getCombinedOrder(db, admin, { groupId: group.id });
    expect(view.members.flatMap((m) => m.lines).filter((l) => l.kitOutOfDate)).toEqual([]);
  });
});
