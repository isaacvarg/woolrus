import type { CreateKitInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { Actor } from "../permissions";
import {
  archiveKit,
  createKit,
  getKit,
  listKits,
  restoreKit,
  searchKitItems,
  uniqueRefusal,
  updateKit,
} from "./service";

// SPEC-kits "Model", "API", "Permissions" and success criterion 12 (ticket #300).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let wooId = 1000;
async function product(name: string, sku: string) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

async function variation(productId: string, name: string, sku: string) {
  return db.productVariation.create({
    data: {
      productId,
      wooVariationId: wooId++,
      name,
      sku,
      attributes: [],
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

let key = 0;
const nextKey = () => `kit-key-${String(++key).padStart(8, "0")}`;

/** The 4-pack and the gallon it's made of (SPEC-kits "Objective"). */
async function fourPack() {
  const pack = await product("Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons", "BASE1548F");
  const gallon = await product("Luxurious Bath & Shower Gel Base | Gallon", "BASE1548G");
  const input: CreateKitInput = {
    idempotencyKey: nextKey(),
    name: "4 Pack 8lb Gallons",
    source: { productId: pack.id, variationId: null },
    components: [{ productId: gallon.id, variationId: null, quantity: 4 }],
  };
  return { pack, gallon, input };
}

describe("kits", () => {
  let admin: Actor;
  beforeEach(async () => {
    admin = await createActor(db, ["ADMIN"]);
  });

  it("creates the 4-pack kit, audited as kit create", async () => {
    const { pack, gallon, input } = await fourPack();
    const kit = await createKit(db, admin, input);
    expect(kit).toMatchObject({
      name: "4 Pack 8lb Gallons",
      source: { productId: pack.id, variationId: null, sku: "BASE1548F" },
      components: [{ productId: gallon.id, variationId: null, sku: "BASE1548G", quantity: 4 }],
      version: 1,
      archived: false,
      openOrders: 0,
    });
    const audit = await db.auditEvent.findMany({ where: { entityId: kit.id } });
    expect(audit.map((a) => [a.entityType, a.action])).toEqual([["Kit", "create"]]);
  });

  it("creates a Woolrus-only kit with no source, with variations as components", async () => {
    const sampler = await product("Fragrance Oil Sample", "FO-SMP");
    const scents = await Promise.all(
      ["Apple", "Pumpkin", "Cider", "Maple", "Cinnamon"].map((scent, i) =>
        variation(sampler.id, `Fragrance Oil Sample - ${scent} 4 oz`, `FO-SMP-${i}`),
      ),
    );
    const kit = await createKit(db, admin, {
      idempotencyKey: nextKey(),
      name: "Autumn sample pack",
      source: null,
      components: scents.map((v) => ({ productId: sampler.id, variationId: v.id, quantity: 1 })),
    });
    expect(kit.source).toBeNull();
    expect(kit.components.map((c) => c.name)).toEqual(scents.map((v) => v.name));
    const { impact, ...saved } = kit;
    expect(impact).toEqual({ willUpdate: 0, markedOutOfDate: 0 });
    expect(await getKit(db, admin, { id: kit.id })).toEqual(saved);
  });

  it("returns the first result when a create is replayed", async () => {
    const { input } = await fourPack();
    const first = await createKit(db, admin, input);
    expect(await createKit(db, admin, input)).toEqual(first);
    expect(await db.kit.count()).toBe(1);
  });

  it("allows one active kit per source, and frees it when archived", async () => {
    const { input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const again = { ...input, idempotencyKey: nextKey(), name: "Another 4-pack" };
    await expect(createKit(db, admin, again)).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.kits.sourceTaken",
      fields: { source: "errors.kits.sourceTaken" },
    });

    await archiveKit(db, admin, { id: kit.id });
    const replacement = await createKit(db, admin, again);
    expect(replacement.source).toEqual(kit.source);
    // The archived one can't come back while the replacement holds the source.
    await expect(restoreKit(db, admin, { id: kit.id })).rejects.toMatchObject({
      messageKey: "errors.kits.sourceTaken",
    });
  });

  it("keeps active names unique ignoring case", async () => {
    const { input } = await fourPack();
    await createKit(db, admin, input);
    const other = await product("Other", "OTHER");
    await expect(
      createKit(db, admin, {
        ...input,
        idempotencyKey: nextKey(),
        name: " 4 PACK 8LB GALLONS ",
        source: { productId: other.id, variationId: null },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.kits.nameTaken" });
  });

  it("refuses a component that is the kit's own source", async () => {
    const { pack, input } = await fourPack();
    await expect(
      createKit(db, admin, {
        ...input,
        components: [...input.components, { productId: pack.id, variationId: null, quantity: 1 }],
      }),
    ).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      fields: { "components.1": "errors.kits.componentIsSource" },
    });
  });

  it("refuses the same product and variation twice", async () => {
    const { gallon, input } = await fourPack();
    await expect(
      createKit(db, admin, {
        ...input,
        components: [
          { productId: gallon.id, variationId: null, quantity: 2 },
          { productId: gallon.id, variationId: null, quantity: 2 },
        ],
      }),
    ).rejects.toMatchObject({ fields: { "components.1": "errors.kits.duplicateComponent" } });
  });

  it("refuses a variation that isn't the product's", async () => {
    const { gallon, input } = await fourPack();
    const elsewhere = await variation((await product("X", "X")).id, "X - Red", "X-R");
    await expect(
      createKit(db, admin, {
        ...input,
        components: [{ productId: gallon.id, variationId: elsewhere.id, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ fields: { "components.0": "errors.kits.itemNotFound" } });
  });

  it("needs 1 to 20 components, each 1 to 99", async () => {
    const { gallon, input } = await fourPack();
    await expect(createKit(db, admin, { ...input, components: [] })).rejects.toThrow();
    const many = await Promise.all(
      Array.from({ length: 21 }, (_, i) => product(`Item ${i}`, `I-${i}`)),
    );
    await expect(
      createKit(db, admin, {
        ...input,
        components: many.map((p) => ({ productId: p.id, variationId: null, quantity: 1 })),
      }),
    ).rejects.toThrow();
    for (const quantity of [0, 100]) {
      await expect(
        createKit(db, admin, {
          ...input,
          components: [{ productId: gallon.id, variationId: null, quantity }],
        }),
      ).rejects.toThrow();
    }
    // The database agrees, should anything get past the service.
    const kit = await createKit(db, admin, input);
    await expect(
      db.kitComponent.updateMany({ where: { kitId: kit.id }, data: { quantity: 100 } }),
    ).rejects.toThrow(/kit_components_quantity_range/);
    expect(await db.kit.count()).toBe(1);
  });

  it("bumps the version when the components change, not on a rename; every save bumps the revision", async () => {
    const { gallon, input } = await fourPack();
    const kit = await createKit(db, admin, input);
    expect(kit).toMatchObject({ version: 1, revision: 1 });
    const { idempotencyKey: _, ...fields } = input;

    const renamed = await updateKit(db, admin, {
      ...fields,
      id: kit.id,
      expectedRevision: 1,
      name: "Gel base 4-pack",
    });
    expect(renamed).toMatchObject({ name: "Gel base 4-pack", version: 1, revision: 2 });

    const changed = await updateKit(db, admin, {
      ...fields,
      id: kit.id,
      expectedRevision: 2,
      name: "Gel base 4-pack",
      components: [{ productId: gallon.id, variationId: null, quantity: 5 }],
    });
    expect(changed).toMatchObject({ version: 2, revision: 3, components: [{ quantity: 5 }] });

    const audit = await db.auditEvent.findMany({
      where: { entityId: kit.id },
      orderBy: { at: "asc" },
    });
    expect(audit.map((a) => a.action)).toEqual(["create", "update", "update"]);
    expect(audit[2]?.before).toMatchObject({ version: 1 });
    expect(audit[2]?.after).toMatchObject({ version: 2 });
  });

  it("refuses a save from a stale editor", async () => {
    const { gallon, input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const { idempotencyKey: _, ...fields } = input;
    const update = {
      ...fields,
      id: kit.id,
      components: [{ productId: gallon.id, variationId: null, quantity: 6 }],
    };
    await updateKit(db, admin, { ...update, expectedRevision: 1 });
    await expect(updateKit(db, admin, { ...update, expectedRevision: 1 })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.kits.stale",
    });
  });

  it("refuses a stale save after another Admin only renamed the kit", async () => {
    const { input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const { idempotencyKey: _, ...fields } = input;
    await updateKit(db, admin, { ...fields, id: kit.id, expectedRevision: 1, name: "Renamed" });
    // The stale editor still has the old name and would put it back.
    await expect(
      updateKit(db, admin, { ...fields, id: kit.id, expectedRevision: 1 }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.kits.stale" });
    expect((await getKit(db, admin, { id: kit.id })).name).toBe("Renamed");
  });

  it("refuses a stale save after another Admin only changed the source", async () => {
    const { input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const other = await product("Gel Base | 4 Pack (new SKU)", "BASE1548F-2");
    const { idempotencyKey: _, ...fields } = input;
    await updateKit(db, admin, {
      ...fields,
      id: kit.id,
      expectedRevision: 1,
      source: { productId: other.id, variationId: null },
    });
    await expect(
      updateKit(db, admin, { ...fields, id: kit.id, expectedRevision: 1, name: "Stale rename" }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.kits.stale" });
    const saved = await getKit(db, admin, { id: kit.id });
    expect(saved).toMatchObject({ source: { productId: other.id }, version: 1, revision: 2 });
  });

  it("archives and restores, audited, and lists archived kits only when asked", async () => {
    const { input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const archived = await archiveKit(db, admin, { id: kit.id });
    expect(archived.archived).toBe(true);
    expect(await listKits(db, admin, { includeArchived: false })).toEqual([]);
    const { impact: _impact, ...listed } = archived;
    expect(await listKits(db, admin, { includeArchived: true })).toEqual([listed]);

    const { idempotencyKey: _, ...fields } = input;
    await expect(
      updateKit(db, admin, { ...fields, id: kit.id, expectedRevision: 1 }),
    ).rejects.toMatchObject({ messageKey: "errors.kits.archived" });

    expect((await restoreKit(db, admin, { id: kit.id })).archived).toBe(false);
    const audit = await db.auditEvent.findMany({
      where: { entityId: kit.id },
      orderBy: { at: "asc" },
    });
    expect(audit.map((a) => a.action)).toEqual(["create", "archive", "restore"]);
  });

  it("counts open orders with a line on the source", async () => {
    const { input } = await fourPack();
    const { items } = await createOrder(db, { lines: [{ sku: "BASE1548F" }] });
    const line = items[0];
    if (!line?.productId) throw new Error("no product");
    await createOrder(db, {
      status: "COMPLETED",
      lines: [{ sameAs: line }],
    });
    await createOrder(db, { lines: [{ sameAs: line }] });
    const kit = await createKit(db, admin, {
      ...input,
      source: { productId: line.productId, variationId: null },
    });
    expect(kit.openOrders).toBe(2);
  });

  it("finds products and variations by name or SKU", async () => {
    const { gallon } = await fourPack();
    const v = await variation(
      gallon.id,
      "Luxurious Bath & Shower Gel Base | Gallon - Unscented",
      "BASE1548G-U",
    );
    const found = await searchKitItems(db, admin, { search: "base1548g" });
    expect(found.map((i) => [i.productId, i.variationId])).toEqual([
      [gallon.id, null],
      [gallon.id, v.id],
    ]);
    expect(await searchKitItems(db, admin, { search: " " })).toEqual([]);
  });
});

describe("duplicate submits", () => {
  it("answers a double-submitted create with the one kit, not a name conflict", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { input } = await fourPack();
    const results = await Promise.all([1, 2, 3].map(() => createKit(db, admin, input)));
    expect(new Set(results.map((k) => k.id)).size).toBe(1);
    expect(await db.kit.count()).toBe(1);
  });

  it("maps each kit index to its refusal, and leaves any other unique violation alone", async () => {
    await db.kit.create({ data: { name: "Taken" } });
    const nameError = await db.kit.create({ data: { name: "taken" } }).catch((e: unknown) => e);
    expect(uniqueRefusal(nameError)).toMatchObject({ messageKey: "errors.kits.nameTaken" });

    const admin = await createActor(db, ["ADMIN"]);
    const request = {
      key: "dup-key",
      procedure: "kits.create",
      userId: admin.userId,
      response: {},
    };
    await db.idempotentRequest.create({ data: request });
    const keyError = await db.idempotentRequest.create({ data: request }).catch((e: unknown) => e);
    expect(uniqueRefusal(keyError)).toBe(keyError);
  });
});

describe("kit.manage", () => {
  it("refuses every kits procedure to non-Admins", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const { input } = await fourPack();
    const kit = await createKit(db, admin, input);
    const { idempotencyKey: _, ...fields } = input;
    for (const roles of [["PICKER"], ["PACKER"], ["QA"], ["SHIPPER"], ["REPORTS"]] as const) {
      const actor = await createActor(db, [...roles]);
      const calls = [
        () => listKits(db, actor, { includeArchived: false }),
        () => getKit(db, actor, { id: kit.id }),
        () => createKit(db, actor, { ...input, idempotencyKey: nextKey() }),
        () => updateKit(db, actor, { ...fields, id: kit.id, expectedRevision: 1 }),
        () => archiveKit(db, actor, { id: kit.id }),
        () => restoreKit(db, actor, { id: kit.id }),
        () => searchKitItems(db, actor, { search: "BASE" }),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({ messageKey: "errors.forbidden" });
      }
    }
  });
});
