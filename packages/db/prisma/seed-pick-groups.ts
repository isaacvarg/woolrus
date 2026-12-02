import type { Db } from "../src/index";

// Pick groups dev data (SPEC-picking A2 "Dev data").

/**
 * Item type ids from the fake Lumexia's fixtures (`packages/core/src/adapters/lumexia/__fixtures__/
 * item-types.json`), so an item-type filter matches something once dev points at that data.
 */
const ITEM_TYPES = {
  productionBase: "0193f0a1-0000-7000-8000-000000000001",
  finishedGood: "0193f0a1-0000-7000-8000-000000000002",
  packaging: "0193f0a1-0000-7000-8000-000000000003",
} as const;

/** Demo products by SKU and the item type each is linked to. */
const productTypes: [string, string][] = [
  ["DYE-PAIL-5", ITEM_TYPES.productionBase],
  ["WAX-PAIL-5", ITEM_TYPES.productionBase],
  ["KIT-BEANIE", ITEM_TYPES.finishedGood],
  ["SCARF-CA-HS", ITEM_TYPES.finishedGood],
  ["WAX-PAIL-LID", ITEM_TYPES.packaging],
];

const groups = [
  { name: "Samples", filters: [{ type: "nameContains", value: "Sample" }] },
  { name: "Pails", filters: [{ type: "nameContains", value: "Pail" }] },
];

/**
 * Adds the groups an admin hasn't already got (by name, ignoring case) at the end of the list, and
 * links demo products not yet linked to Lumexia to the fixture's item types. Returns the groups added.
 */
export async function seedPickGroups(db: Db): Promise<number> {
  for (const [sku, typeId] of productTypes) {
    await db.product.updateMany({
      where: { sku, rawPayload: { equals: { demo: true } }, lumexiaItemTypeId: null },
      data: { lumexiaItemTypeId: typeId },
    });
  }

  let added = 0;
  for (const group of groups) {
    const existing = await db.pickGroup.findFirst({
      where: { name: { equals: group.name, mode: "insensitive" } },
    });
    if (existing) continue;
    const { _max } = await db.pickGroup.aggregate({ _max: { position: true } });
    await db.pickGroup.create({ data: { ...group, position: (_max.position ?? 0) + 1 } });
    added += 1;
  }
  return added;
}
