import type { Db, OrderItem, WorkflowStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { Actor } from "../permissions";
import { runReresolveJob } from "./jobs";
import { resolveLines } from "./resolve";
import { archiveKit, createKit, restoreKit, updateKit } from "./service";
import { createSuggestedKits } from "./suggest";

// SPEC-kits "UI": saving a kit says how many untouched orders will update and how many in-progress
// orders will be marked out of date (review fixes, 2026-12-03).

const db: Db = testDb();
afterAll(() => db.$disconnect());

let admin: Actor;
beforeEach(async () => {
  await resetDb(db);
  admin = await createActor(db, ["ADMIN"]);
});

let n = 0;
const nextKey = () => `impact-key-${String(++n).padStart(8, "0")}`;

async function product(name: string, sku: string) {
  return db.product.create({
    data: {
      wooProductId: 910_000 + ++n,
      type: "simple",
      name,
      sku,
      physical: true,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

type Product = Awaited<ReturnType<typeof product>>;

/** An order with one line of `pack`, resolved as at import. */
async function packOrder(pack: Product, status: WorkflowStatus = "PENDING") {
  const built = await createOrder(db, {
    status,
    lines: [{ sameAs: { productId: pack.id, variationId: null, name: pack.name, sku: pack.sku } }],
  });
  await resolveLines(db, built.order.id, { now: new Date() });
  return { order: built.order, lineId: (built.items[0] as OrderItem).id };
}

const fields = (pack: Product, gallon: Product, quantity = 4) => ({
  name: "4 Pack 8lb Gallons",
  source: { productId: pack.id, variationId: null },
  components: [{ productId: gallon.id, variationId: null, quantity }],
});

describe("a kit save's impact", () => {
  it("counts untouched orders that will update and worked or claimed ones marked out of date", async () => {
    const pack = await product("4 Pack 8lb Gallons", "BASE1548F");
    const gallon = await product("Gallon", "BASE1548G");
    await packOrder(pack);
    await packOrder(pack);
    const picked = await packOrder(pack);
    await db.orderItem.update({
      where: { id: picked.lineId },
      data: { pickStatus: "PICKED", pickedQuantity: 1, pickedAt: new Date() },
    });
    const claimed = await packOrder(pack);
    const picker = await createActor(db, ["PICKER"]);
    await db.order.update({
      where: { id: claimed.order.id },
      data: { claimedById: picker.userId, claimedAt: new Date() },
    });
    await packOrder(pack, "PICKING");
    // Neither: a closed order, and a line an Admin set by hand.
    await packOrder(pack, "COMPLETED");
    const manual = await packOrder(pack);
    await db.orderItem.update({ where: { id: manual.lineId }, data: { kitResolution: "MANUAL" } });

    const kit = await createKit(db, admin, { idempotencyKey: nextKey(), ...fields(pack, gallon) });
    expect(kit.impact).toEqual({ willUpdate: 2, markedOutOfDate: 3 });
  });

  it("is nothing for a rename, and counts the kit's lines for a new component quantity", async () => {
    const pack = await product("4 Pack 8lb Gallons", "BASE1548F");
    const gallon = await product("Gallon", "BASE1548G");
    const kit = await createKit(db, admin, { idempotencyKey: nextKey(), ...fields(pack, gallon) });
    const untouched = await packOrder(pack);
    const picked = await packOrder(pack);
    expect(untouched.lineId).toBeDefined();
    await db.orderItem.updateMany({
      where: { soldAsId: picked.lineId },
      data: { pickStatus: "PICKED", pickedQuantity: 1, pickedAt: new Date() },
    });

    const renamed = await updateKit(db, admin, {
      ...fields(pack, gallon),
      id: kit.id,
      expectedRevision: kit.revision,
      name: "Renamed",
    });
    expect(renamed.impact).toEqual({ willUpdate: 0, markedOutOfDate: 0 });

    const changed = await updateKit(db, admin, {
      ...fields(pack, gallon, 5),
      id: kit.id,
      expectedRevision: renamed.revision,
    });
    expect(changed.impact).toEqual({ willUpdate: 1, markedOutOfDate: 1 });
  });

  it("counts a moved source's old and new lines", async () => {
    const pack = await product("4 Pack 8lb Gallons", "BASE1548F");
    const newPack = await product("4 Pack 8lb Gallons (new)", "BASE1548F2");
    const gallon = await product("Gallon", "BASE1548G");
    const kit = await createKit(db, admin, { idempotencyKey: nextKey(), ...fields(pack, gallon) });
    await packOrder(pack);
    await packOrder(newPack);
    const moved = await updateKit(db, admin, {
      ...fields(newPack, gallon),
      id: kit.id,
      expectedRevision: kit.revision,
    });
    expect(moved.impact).toEqual({ willUpdate: 2, markedOutOfDate: 0 });
  });

  it("counts the kit's lines when archiving, and its source's when restoring", async () => {
    const pack = await product("4 Pack 8lb Gallons", "BASE1548F");
    const gallon = await product("Gallon", "BASE1548G");
    const kit = await createKit(db, admin, { idempotencyKey: nextKey(), ...fields(pack, gallon) });
    await packOrder(pack);
    await packOrder(pack, "PACKING");

    const archived = await archiveKit(db, admin, { id: kit.id });
    expect(archived.impact).toEqual({ willUpdate: 1, markedOutOfDate: 1 });
    await runReresolveJob(db, { kitId: kit.id });
    expect((await archiveKit(db, admin, { id: kit.id })).impact).toEqual({
      willUpdate: 0,
      markedOutOfDate: 0,
    });

    const restored = await restoreKit(db, admin, { id: kit.id });
    expect(restored.impact).toEqual({ willUpdate: 1, markedOutOfDate: 1 });
  });

  it("totals Create all suggested kits", async () => {
    const pack = await product("Gel Base | 4 Pack", "BASE1548F");
    const gallon = await product("Gel Base | Gallon", "BASE1548G");
    const blocks = await product("Melt | 3 Pack", "MP-004P3");
    const block = await product("Melt | Block", "MP-004B");
    await packOrder(pack);
    await packOrder(blocks);
    await packOrder(blocks, "PICKING");
    const result = await createSuggestedKits(db, admin, {
      idempotencyKey: nextKey(),
      entries: [
        { sourceProductId: pack.id, componentProductId: gallon.id, quantity: 4 },
        { sourceProductId: blocks.id, componentProductId: block.id, quantity: 3 },
      ],
    });
    expect(result.created).toHaveLength(2);
    expect(result.impact).toEqual({ willUpdate: 2, markedOutOfDate: 1 });
  });
});
