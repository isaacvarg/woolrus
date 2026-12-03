import type { Db, OrderItem } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fullActivity } from "../../test/activity";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { Actor } from "../permissions";
import { getOrder } from "../workflow/queries";
import { resetLineKit, setLineKit } from "./correct";
import { runReresolveJob } from "./jobs";
import { resolveLines } from "./resolve";
import { archiveKit, createKit, updateKit } from "./service";

// SPEC-kits "Per-order correction (`kits/correct.ts`)", "History", success criterion 7 (ticket #304).

const db: Db = testDb();
afterAll(() => db.$disconnect());

let admin: Actor;
beforeEach(async () => {
  await resetDb(db);
  admin = await createActor(db, ["ADMIN"]);
});

let n = 0;
const nextKey = () => `correct-key-${String(++n).padStart(8, "0")}`;

async function product(name: string, sku: string, priceCents: number) {
  return db.product.create({
    data: {
      wooProductId: 800_000 + ++n,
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

/** The 4-pack, its gallon and a quart, the pack's kit, and a second kit for the quart. */
async function setup() {
  const pack = await product("4 Pack 8lb Gallons", "BASE1548F", 21996);
  const gallon = await product("Gallon", "BASE1548G", 5499);
  const quart = await product("Quart", "BASE1548Q", 1599);
  const packKit = await createKit(db, admin, {
    idempotencyKey: nextKey(),
    name: "4 Pack 8lb Gallons",
    source: { productId: pack.id, variationId: null },
    components: [{ productId: gallon.id, variationId: null, quantity: 4 }],
  });
  const quartKit = await createKit(db, admin, {
    idempotencyKey: nextKey(),
    name: "Quart dozen",
    source: null,
    components: [{ productId: quart.id, variationId: null, quantity: 12 }],
  });
  return { pack, gallon, quart, packKit, quartKit };
}

/** A pending order with 2 × the pack and a soap, resolved as at import. */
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
  const order = await db.order.findUniqueOrThrow({ where: { id: built.order.id } });
  return { order, soldAsId: soldAs.id, soapId: (built.items[1] as OrderItem).id };
}

const componentsOf = (soldAsId: string) =>
  db.orderItem.findMany({
    where: { soldAsId },
    orderBy: { createdAt: "asc" },
    select: { id: true, productId: true, quantity: true },
  });

const lineRow = (id: string) =>
  db.orderItem.findUniqueOrThrow({
    where: { id },
    select: { kitId: true, kitVersion: true, kitResolution: true },
  });

const versionOf = async (orderId: string) =>
  (await db.order.findUniqueOrThrow({ where: { id: orderId } })).version;

describe("setLineKit", () => {
  it("switches a pack line to another kit: rebuilds the components, marks it MANUAL, bumps the version and audits it", async () => {
    const { pack, quart, quartKit } = await setup();
    const { order, soldAsId } = await packOrder(pack);

    await setLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: quartKit.id,
      reason: "Customer asked for quarts",
      expectedVersion: order.version,
    });

    expect(await componentsOf(soldAsId)).toMatchObject([{ productId: quart.id, quantity: 24 }]);
    expect(await lineRow(soldAsId)).toEqual({
      kitId: quartKit.id,
      kitVersion: 1,
      kitResolution: "MANUAL",
    });
    expect(await versionOf(order.id)).toBe(order.version + 1);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: soldAsId, action: "orderItem.kitChange" },
    });
    expect(audit).toMatchObject({
      actorId: admin.userId,
      orderId: order.id,
      before: { kitId: expect.any(String), kitName: "4 Pack 8lb Gallons" },
      after: {
        kitId: quartKit.id,
        kitName: "Quart dozen",
        resolution: "MANUAL",
        reason: "Customer asked for quarts",
      },
    });
  });

  it("ships a pack as sold: no kit, no components, MANUAL, and the line is worked on the floor", async () => {
    const { pack } = await setup();
    const { order, soldAsId } = await packOrder(pack);

    await setLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: null,
      reason: "Ships in its own case",
      expectedVersion: order.version,
    });

    expect(await componentsOf(soldAsId)).toEqual([]);
    expect(await lineRow(soldAsId)).toEqual({
      kitId: null,
      kitVersion: null,
      kitResolution: "MANUAL",
    });
    const view = await getOrder(db, admin, { id: order.id });
    expect(view.lines.find((l) => l.id === soldAsId)).toMatchObject({
      floor: true,
      kit: null,
      resolution: "MANUAL",
      kitOutOfDate: null,
    });
  });

  it("shows the change in the order's history with the reason", async () => {
    const { pack } = await setup();
    const { order, soldAsId } = await packOrder(pack);

    await setLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: null,
      reason: "Ships in its own case",
      expectedVersion: order.version,
    });

    const { entries } = await fullActivity(db, admin, { id: order.id });
    expect(entries.find((e) => e.action === "orderItem.kitChange")).toMatchObject({
      category: "store",
      params: { line: "4 Pack 8lb Gallons", change: "none", reason: "Ships in its own case" },
    });
  });

  it("is refused once a component was picked (errors.kits.lineStarted)", async () => {
    const { pack } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    const [gallon] = await componentsOf(soldAsId);
    await db.orderItem.update({
      where: { id: gallon?.id },
      data: { pickedQuantity: 1 },
    });

    await expect(
      setLineKit(db, admin, {
        orderId: order.id,
        orderItemId: soldAsId,
        kitId: null,
        reason: "Too late",
        expectedVersion: order.version,
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.kits.lineStarted" });
    expect(await lineRow(soldAsId)).toMatchObject({ kitResolution: "AUTO" });
  });

  it("is refused on a stale version, an archived kit and a component line", async () => {
    const { pack, quartKit } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    const [component] = await componentsOf(soldAsId);
    const base = { orderId: order.id, orderItemId: soldAsId, reason: "Because" };

    await expect(
      setLineKit(db, admin, { ...base, kitId: null, expectedVersion: order.version - 1 }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });

    await archiveKit(db, admin, { id: quartKit.id });
    await expect(
      setLineKit(db, admin, { ...base, kitId: quartKit.id, expectedVersion: order.version }),
    ).rejects.toMatchObject({ messageKey: "errors.kits.archived" });

    await expect(
      setLineKit(db, admin, {
        ...base,
        orderItemId: component?.id ?? "",
        kitId: null,
        expectedVersion: order.version,
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("is allowed for an Admin and forbidden for everyone else (kit.manage)", async () => {
    const { pack } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    const input = {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: null,
      reason: "Because",
      expectedVersion: order.version,
    };
    for (const roles of [["SHIPPER"], ["QA"], ["PICKER", "PACKER"]] as const) {
      const actor = await createActor(db, [...roles]);
      await expect(setLineKit(db, actor, input)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    await expect(setLineKit(db, admin, input)).resolves.toMatchObject({ id: order.id });
  });

  it("survives a later kit edit and the re-resolution job", async () => {
    const { pack, quart, quartKit, packKit, gallon } = await setup();
    const switched = await packOrder(pack);
    const shipped = await packOrder(pack);
    const untouched = await packOrder(pack);
    await setLineKit(db, admin, {
      orderId: switched.order.id,
      orderItemId: switched.soldAsId,
      kitId: quartKit.id,
      reason: "Quarts",
      expectedVersion: switched.order.version,
    });
    await setLineKit(db, admin, {
      orderId: shipped.order.id,
      orderItemId: shipped.soldAsId,
      kitId: null,
      reason: "As sold",
      expectedVersion: shipped.order.version,
    });

    // The pack kit now holds 2 gallons, and the quart kit 6 quarts: both re-resolve.
    const editedPack = await updateKit(db, admin, {
      id: packKit.id,
      expectedRevision: packKit.revision,
      name: packKit.name,
      source: { productId: pack.id, variationId: null },
      components: [{ productId: gallon.id, variationId: null, quantity: 2 }],
    });
    const editedQuart = await updateKit(db, admin, {
      id: quartKit.id,
      expectedRevision: quartKit.revision,
      name: quartKit.name,
      source: null,
      components: [{ productId: quart.id, variationId: null, quantity: 6 }],
    });
    await runReresolveJob(db, { kitId: editedPack.id });
    await runReresolveJob(db, { kitId: editedQuart.id });

    expect(await componentsOf(untouched.soldAsId)).toMatchObject([
      { productId: gallon.id, quantity: 4 },
    ]);
    expect(await componentsOf(switched.soldAsId)).toMatchObject([
      { productId: quart.id, quantity: 24 },
    ]);
    expect(await lineRow(switched.soldAsId)).toEqual({
      kitId: quartKit.id,
      kitVersion: 1,
      kitResolution: "MANUAL",
    });
    expect(await componentsOf(shipped.soldAsId)).toEqual([]);
    expect(await lineRow(shipped.soldAsId)).toEqual({
      kitId: null,
      kitVersion: null,
      kitResolution: "MANUAL",
    });
  });
});

describe("resetLineKit", () => {
  it("clears MANUAL and resolves the line as at import", async () => {
    const { pack, gallon, packKit } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    await setLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: null,
      reason: "As sold",
      expectedVersion: order.version,
    });

    await resetLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      expectedVersion: order.version + 1,
    });

    expect(await componentsOf(soldAsId)).toMatchObject([{ productId: gallon.id, quantity: 8 }]);
    expect(await lineRow(soldAsId)).toEqual({
      kitId: packKit.id,
      kitVersion: 1,
      kitResolution: "AUTO",
    });
    expect(await versionOf(order.id)).toBe(order.version + 2);
    const { entries } = await fullActivity(db, admin, { id: order.id });
    expect(
      entries.find((e) => e.action === "orderItem.kitChange" && e.params?.change === "auto"),
    ).toBeDefined();
  });

  it("audits what the reset resolved to: no kit when none matches", async () => {
    const { pack, packKit } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    await setLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      kitId: null,
      reason: "As sold",
      expectedVersion: order.version,
    });
    await archiveKit(db, admin, { id: packKit.id });

    await resetLineKit(db, admin, {
      orderId: order.id,
      orderItemId: soldAsId,
      expectedVersion: order.version + 1,
    });

    expect(await lineRow(soldAsId)).toEqual({ kitId: null, kitVersion: null, kitResolution: null });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: soldAsId, action: "orderItem.kitChange" },
      orderBy: { at: "desc" },
    });
    expect(audit.after).toMatchObject({ kitId: null, kitName: null, resolution: null });
  });

  it("is refused once a component was picked, and for non-Admins", async () => {
    const { pack } = await setup();
    const { order, soldAsId } = await packOrder(pack);
    const input = { orderId: order.id, orderItemId: soldAsId, expectedVersion: order.version };

    const manager = await createActor(db, ["SHIPPER"]);
    await expect(resetLineKit(db, manager, input)).rejects.toMatchObject({ kind: "FORBIDDEN" });

    const [gallon] = await componentsOf(soldAsId);
    await db.orderItem.update({ where: { id: gallon?.id }, data: { pickedQuantity: 1 } });
    await expect(resetLineKit(db, admin, input)).rejects.toMatchObject({
      messageKey: "errors.kits.lineStarted",
    });
  });
});

describe("the order page", () => {
  it("lists the lines an Admin may correct, and none for anyone else", async () => {
    const { pack } = await setup();
    const { order, soldAsId, soapId } = await packOrder(pack);

    const view = await getOrder(db, admin, { id: order.id });
    expect(new Set(view.kitCorrectableLineIds)).toEqual(new Set([soldAsId, soapId]));

    const manager = await createActor(db, ["SHIPPER"]);
    expect((await getOrder(db, manager, { id: order.id })).kitCorrectableLineIds).toEqual([]);
  });
});
