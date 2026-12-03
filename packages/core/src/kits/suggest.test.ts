import type { SuggestedKitEntry } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { queues } from "../jobs";
import type { Actor } from "../permissions";
import { archiveKit, createKit } from "./service";
import {
  type CatalogItem,
  createSuggestedKits,
  listKitSuggestions,
  packSize,
  skuStem,
  suggestComponent,
} from "./suggest";

// SPEC-kits "Suggestions" and success criterion 11 (ticket #305).

describe("packSize", () => {
  it.each([
    ["Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons", 4],
    ["Melt & Pour | 3 Pack 20lb Blocks", 3],
    ["Soap 12pack", 12],
    ["Gel Base | Gallon", null],
    ["Backpack", null],
    ["0 Pack", null],
  ])("%s → %s", (name, n) => {
    expect(packSize(name)).toBe(n);
  });
});

describe("skuStem", () => {
  it.each([
    ["BASE1548F", "BASE1548"],
    ["BASE1548G", "BASE1548"],
    ["MP-004P3", "MP-004"],
    ["mp-004b", "MP-004"],
    ["BASE1548", "BASE1548"],
    [" ", null],
    [null, null],
  ])("%s → %s", (sku, stem) => {
    expect(skuStem(sku)).toBe(stem);
  });
});

describe("suggestComponent", () => {
  let id = 0;
  const item = (name: string, sku: string | null, weightOz: number | null): CatalogItem => ({
    productId: `p${++id}`,
    variationId: null,
    name,
    sku,
    weightOz,
  });
  const fourPack = item("Gel Base | 4 Pack 8lb Gallons", "BASE1548F", 608);
  const gallon = item("Gel Base | Gallon", "BASE1548G", 152);
  const sample = item("Gel Base | Sample", "BASE1548S", 4);
  const quart = item("Gel Base | Quart", "BASE1548Q", 38);
  const otherStem = item("Other | Gallon", "BASE1549G", 152);

  it("picks the same stem whose weight × N is closest to the pack's", () => {
    expect(suggestComponent(fourPack, 4, [fourPack, quart, gallon, sample, otherStem])).toBe(
      gallon,
    );
  });

  it("suggests 3 × the 20 lb block for the 3-pack of blocks", () => {
    const pack = item("Melt & Pour | 3 Pack 20lb Blocks", "MP-004P3", 1056);
    const block = item("Melt & Pour | 20lb Block", "MP-004B", 368);
    const small = item("Melt & Pour | 2lb Tray", "MP-004T", 32);
    expect(suggestComponent(pack, 3, [pack, small, block])).toBe(block);
  });

  it("leaves out samples, other packs and items without a weight", () => {
    const twoPack = item("Gel Base | 2 Pack Gallons", "BASE1548D", 304);
    const noWeight = item("Gel Base | Gallon (old)", "BASE1548H", null);
    expect(suggestComponent(fourPack, 4, [sample, twoPack, noWeight])).toBeNull();
  });

  it("suggests nothing for a pack with no weight or no SKU", () => {
    expect(suggestComponent({ ...fourPack, weightOz: null }, 4, [gallon])).toBeNull();
    expect(suggestComponent({ ...fourPack, sku: null }, 4, [gallon])).toBeNull();
  });
});

const db: Db = testDb();
afterAll(() => db.$disconnect());

let n = 0;
const nextKey = () => `suggest-key-${String(++n).padStart(8, "0")}`;
let wooId = 5000;
async function product(name: string, sku: string, weightOz: number | null) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      weightOz,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

const jobs = () =>
  db.$queryRaw<{ kitId: string }[]>`
    SELECT data->>'kitId' AS "kitId" FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;

/** The dev catalog's two kinds of pack (SPEC-kits "Suggestions"). */
async function catalog() {
  const fourPack = await product("Gel Base | 4 Pack 8lb Gallons", "BASE1548F", 608);
  const gallon = await product("Gel Base | Gallon", "BASE1548G", 152);
  await product("Gel Base | Sample", "BASE1548S", 4);
  const threePack = await product("Melt & Pour | 3 Pack 20lb Blocks", "MP-004P3", 1056);
  const block = await product("Melt & Pour | 20lb Block", "MP-004B", 368);
  const lonely = await product("Lonely | 6 Pack", "LONE1P6", 300);
  return { fourPack, gallon, threePack, block, lonely };
}

describe("kit suggestions", () => {
  let admin: Actor;
  beforeEach(async () => {
    await resetDb(db);
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;
    admin = await createActor(db, ["ADMIN"]);
  });

  it("lists packs without a kit, with their suggestion and open orders", async () => {
    const { fourPack, gallon, threePack, block, lonely } = await catalog();
    const { items } = await createOrder(db, {
      lines: [{ sku: "BASE1548F-ORDER", name: "Ordered | 2 Pack" }],
    });
    const ordered = items[0]?.productId as string;
    await createOrder(db, { lines: [{ sameAs: items[0] }] });
    await createOrder(db, { status: "COMPLETED", lines: [{ sameAs: items[0] }] });

    const list = await listKitSuggestions(db, admin);
    const byPack = new Map(list.map((s) => [s.pack.productId, s]));
    expect(byPack.get(fourPack.id)).toMatchObject({
      pack: { sku: "BASE1548F", weightOz: 608 },
      packSize: 4,
      component: { productId: gallon.id, variationId: null, sku: "BASE1548G", weightOz: 152 },
      quantity: 4,
      openOrders: 0,
    });
    expect(byPack.get(threePack.id)?.component?.productId).toBe(block.id);
    expect(byPack.get(lonely.id)).toMatchObject({ component: null });
    // Busiest first.
    expect(list[0]).toMatchObject({ pack: { productId: ordered }, openOrders: 2 });
    expect(byPack.has(gallon.id)).toBe(false);
  });

  it("doesn't list a pack with an active kit, and lists it again once archived", async () => {
    const { fourPack, gallon } = await catalog();
    const kit = await createKit(db, admin, {
      idempotencyKey: nextKey(),
      name: "4-pack",
      source: { productId: fourPack.id, variationId: null },
      components: [{ productId: gallon.id, variationId: null, quantity: 4 }],
    });
    const packs = async () => (await listKitSuggestions(db, admin)).map((s) => s.pack.productId);
    expect(await packs()).not.toContain(fourPack.id);
    await archiveKit(db, admin, { id: kit.id });
    expect(await packs()).toContain(fourPack.id);
  });

  it("creates the ticked suggestions, skips one that conflicts, and queues a job per kit", async () => {
    const { fourPack, gallon, threePack, block, lonely } = await catalog();
    const lonelyComponent = await product("Lonely | Single", "LONE1S1", 50);
    const entries: SuggestedKitEntry[] = [
      {
        sourceProductId: fourPack.id,
        sourceVariationId: null,
        componentProductId: gallon.id,
        componentVariationId: null,
        quantity: 4,
      },
      {
        sourceProductId: threePack.id,
        sourceVariationId: null,
        componentProductId: block.id,
        componentVariationId: null,
        quantity: 3,
      },
      {
        sourceProductId: lonely.id,
        sourceVariationId: null,
        componentProductId: lonelyComponent.id,
        componentVariationId: null,
        quantity: 6,
      },
    ];
    // Someone created the 3-pack's kit since the list loaded.
    await createKit(db, admin, {
      idempotencyKey: nextKey(),
      name: "Blocks by hand",
      source: { productId: threePack.id, variationId: null },
      components: [{ productId: block.id, variationId: null, quantity: 3 }],
    });
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.kitsReresolve}`;

    const result = await createSuggestedKits(db, admin, { idempotencyKey: nextKey(), entries });

    expect(result.created.map((k) => [k.name, k.components[0]?.quantity])).toEqual([
      ["Gel Base | 4 Pack 8lb Gallons", 4],
      ["Lonely | 6 Pack", 6],
    ]);
    expect(result.skipped).toEqual([
      {
        entry: entries[1],
        name: "Melt & Pour | 3 Pack 20lb Blocks",
        reason: "errors.kits.sourceTaken",
      },
    ]);
    expect((await jobs()).map((j) => j.kitId).sort()).toEqual(
      result.created.map((k) => k.id).sort(),
    );
    const audit = await db.auditEvent.findMany({
      where: { entityType: "Kit", entityId: { in: result.created.map((k) => k.id) } },
    });
    expect(audit).toHaveLength(2);
    for (const row of audit) {
      expect(row.action).toBe("create");
      expect(row.after).toMatchObject({ bulk: true });
    }
  });

  it("skips an entry that breaks a kit rule and one whose source is gone", async () => {
    const { fourPack, gallon } = await catalog();
    const result = await createSuggestedKits(db, admin, {
      idempotencyKey: nextKey(),
      entries: [
        { sourceProductId: fourPack.id, componentProductId: fourPack.id, quantity: 4 },
        {
          sourceProductId: "0190a000-0000-7000-8000-0000000000ff",
          componentProductId: gallon.id,
          quantity: 4,
        },
        // A second entry for the same source loses to the first.
        { sourceProductId: fourPack.id, componentProductId: gallon.id, quantity: 4 },
        { sourceProductId: fourPack.id, componentProductId: gallon.id, quantity: 2 },
      ],
    });
    expect(result.created).toHaveLength(1);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      "errors.kits.componentIsSource",
      "errors.kits.itemNotFound",
      "errors.kits.nameTaken",
    ]);
  });

  it("returns the first result when replayed", async () => {
    const { fourPack, gallon } = await catalog();
    const input = {
      idempotencyKey: nextKey(),
      entries: [{ sourceProductId: fourPack.id, componentProductId: gallon.id, quantity: 4 }],
    };
    const first = await createSuggestedKits(db, admin, input);
    expect(await createSuggestedKits(db, admin, input)).toEqual(first);
    expect(await db.kit.count()).toBe(1);
  });

  it("answers a double submit with the first result, not a skip or an error", async () => {
    const { fourPack, gallon } = await catalog();
    const input = {
      idempotencyKey: nextKey(),
      entries: [{ sourceProductId: fourPack.id, componentProductId: gallon.id, quantity: 4 }],
    };
    const results = await Promise.all([1, 2, 3].map(() => createSuggestedKits(db, admin, input)));
    for (const result of results) {
      expect(result).toMatchObject({ created: [{ name: fourPack.name }], skipped: [] });
    }
    expect(await db.kit.count()).toBe(1);
  });
});

describe("kit suggestions: kit.manage", () => {
  beforeEach(() => resetDb(db));

  it("lets an Admin through and refuses everyone else", async () => {
    const { fourPack, gallon } = await catalog();
    const admin = await createActor(db, ["ADMIN"]);
    await expect(listKitSuggestions(db, admin)).resolves.toBeInstanceOf(Array);
    for (const role of ["PICKER", "PACKER", "REPORTS"] as const) {
      const actor = await createActor(db, [role]);
      await expect(listKitSuggestions(db, actor)).rejects.toMatchObject({
        messageKey: "errors.forbidden",
      });
      await expect(
        createSuggestedKits(db, actor, {
          idempotencyKey: nextKey(),
          entries: [{ sourceProductId: fourPack.id, componentProductId: gallon.id, quantity: 4 }],
        }),
      ).rejects.toMatchObject({ messageKey: "errors.forbidden" });
    }
    expect(await db.kit.count()).toBe(0);
  });
});
