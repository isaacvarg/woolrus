import type { Db } from "../src/index";

// Inserts dev data (SPEC-inserts user story 1, "Files expected to change", #330): the Woolrus-only
// Autumn sample pack kit of five 4 oz samples, and the Autumn samples rule that adds it to every
// order from Sept 22 to Nov 30, declared at $1 a sample. Dev stack only, like the other demo data.
// Re-running adds what's missing and never resets what someone changed.
//
// The window is 2026's, so the rule shows in Settings → Inserts but adds nothing to orders imported
// now: an every-order rule in window would put five samples on every dev and e2e order.

// Demo ids sit after the kits demo's 9,700,000+ range.
const ID_BASE = 9_800_000;

export const AUTUMN_KIT = "Autumn sample pack";
export const AUTUMN_RULE = "Autumn samples";

type DemoItem = { sku: string; name: string; weightOz: number };

// 4 oz samples the dev store sells; the seed adds only the ones missing.
const samples: DemoItem[] = [
  { sku: "BASE1480S", name: "Aloe Gel Base | 4oz Sample", weightOz: 5 },
  { sku: "BASE1532S", name: "Sugar & Shea Body Polish Base | 4oz Sample", weightOz: 5 },
  { sku: "BASE1544S", name: "Glowing Skin Sugar Scrub Base | 4oz Sample", weightOz: 5 },
  { sku: "BASE1548S", name: "Luxurious Bath & Shower Gel Base | 4oz Sample", weightOz: 5 },
  { sku: "BASE1632S", name: "Foaming Bath Whip Base | 4oz Sample", weightOz: 5 },
];

// The store's day boundaries (America/Chicago): Sept 22 starts at 05:00 UTC (CDT), and Nov 30
// ends at 06:00 UTC on Dec 1 (CST).
const STARTS_AT = new Date("2026-09-22T05:00:00.000Z");
const ENDS_AT = new Date("2026-12-01T05:59:59.999Z");

/** The store's product with this SKU, or a demo one when the store hasn't got it. */
async function productId(db: Db, item: DemoItem, index: number): Promise<string> {
  const existing = await db.product.findFirst({
    where: { sku: item.sku },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (existing) return existing.id;
  const created = await db.product.create({
    data: {
      wooProductId: ID_BASE + index + 1,
      type: "simple",
      name: item.name,
      sku: item.sku,
      priceCents: 0,
      weightOz: item.weightOz,
      rawPayload: { demo: true },
      syncedAt: new Date(),
    },
    select: { id: true },
  });
  return created.id;
}

/** Adds the inserts dev data that's missing; returns how many rules it added (0 or 1). */
export async function seedDemoInserts(db: Db): Promise<number> {
  const named = (name: string) => ({
    name: { equals: name, mode: "insensitive" as const },
    archivedAt: null,
  });

  // A Woolrus-only kit (no source product): one active kit with that name, made here or by hand.
  let kit = await db.kit.findFirst({ where: named(AUTUMN_KIT), select: { id: true } });
  if (!kit) {
    const ids: string[] = [];
    for (const [index, item] of samples.entries()) ids.push(await productId(db, item, index));
    kit = await db.kit.create({
      data: {
        name: AUTUMN_KIT,
        components: {
          create: ids.map((id, position) => ({ productId: id, quantity: 1, position })),
        },
      },
      select: { id: true },
    });
  }

  if (await db.insertRule.findFirst({ where: named(AUTUMN_RULE) })) return 0;
  // Last, as core's `createInsertRule` places a new rule.
  const last = await db.insertRule.aggregate({ _max: { position: true } });
  await db.insertRule.create({
    data: {
      name: AUTUMN_RULE,
      kitId: kit.id,
      quantity: 1,
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      customsValueCents: 100,
      position: (last._max.position ?? -1) + 1,
    },
  });
  return 1;
}
