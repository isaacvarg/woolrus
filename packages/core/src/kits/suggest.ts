import {
  CreateSuggestedKitsInput,
  type CreateSuggestedKitsResult,
  type Kit as KitDto,
  type KitSuggestion,
  type KitSuggestionItem,
  type SuggestedKitEntry,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { AppError } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { isSample } from "../lumexia/needs-lot";
import { type Actor, assertCan } from "../permissions";
import { addImpact, noImpact, saveImpact } from "./impact";
import { insertKit, uniqueRefusal } from "./service";

// Suggestions (SPEC-kits "Suggestions"): store packs ("4 Pack") with no active kit are listed with a
// suggested component, so an Admin can create their kits after reviewing them. Nothing here creates
// a kit on its own: `createSuggestedKits` runs only on an Admin's confirmed list.

const PACK = /(\d+) ?pack\b/i;

/** N in a name like "Gel Base | 4 Pack 8lb Gallons", or null when the name isn't a pack's. */
export function packSize(name: string): number | null {
  const match = PACK.exec(name);
  if (!match) return null;
  const n = Number(match[1]);
  return n >= 1 && n <= 99 ? n : null;
}

/**
 * The SKU minus its trailing size letters (and a digit or two after them), upper-cased:
 * `BASE1548F` → `BASE1548`, `MP-004P3` → `MP-004`. A SKU with no such suffix is its own stem.
 */
export function skuStem(sku: string | null): string | null {
  const trimmed = sku?.trim();
  if (!trimmed) return null;
  const match = /^(.*\d)[a-z]+\d{0,2}$/i.exec(trimmed);
  return (match?.[1] ?? trimmed).toUpperCase();
}

export type CatalogItem = KitSuggestionItem;

const sameItem = (a: CatalogItem, b: CatalogItem) =>
  a.productId === b.productId && a.variationId === b.variationId;

/**
 * The item with the pack's SKU stem whose weight × N is closest to the pack's weight, leaving out
 * the pack itself, other packs, samples and items without a weight. Null when the pack has no
 * weight or nothing qualifies. Ties go to the SKU that sorts first.
 */
export function suggestComponent(
  pack: CatalogItem,
  n: number,
  catalog: readonly CatalogItem[],
): CatalogItem | null {
  const stem = skuStem(pack.sku);
  if (!stem || pack.weightOz === null) return null;
  const packWeight = pack.weightOz;
  const distance = (item: CatalogItem) => Math.abs((item.weightOz ?? 0) * n - packWeight);
  const candidates = catalog.filter(
    (item) =>
      !sameItem(item, pack) &&
      item.weightOz !== null &&
      item.weightOz > 0 &&
      skuStem(item.sku) === stem &&
      !isSample(item) &&
      packSize(item.name) === null,
  );
  candidates.sort((a, b) => distance(a) - distance(b) || (a.sku ?? "").localeCompare(b.sku ?? ""));
  return candidates[0] ?? null;
}

/** Every product and variation with a SKU, as suggestions compare them. */
async function loadCatalog(db: Db | DbTx): Promise<CatalogItem[]> {
  const [products, variations] = await Promise.all([
    db.product.findMany({
      where: { sku: { not: null } },
      select: { id: true, name: true, sku: true, weightOz: true },
    }),
    db.productVariation.findMany({
      where: { sku: { not: null } },
      select: { id: true, productId: true, name: true, sku: true, weightOz: true },
    }),
  ]);
  const weight = (w: { toNumber(): number } | null) => (w === null ? null : w.toNumber());
  return [
    ...products.map((p) => ({
      productId: p.id,
      variationId: null,
      name: p.name,
      sku: p.sku,
      weightOz: weight(p.weightOz),
    })),
    ...variations.map((v) => ({
      productId: v.productId,
      variationId: v.id,
      name: v.name,
      sku: v.sku,
      weightOz: weight(v.weightOz),
    })),
  ];
}

/** Open orders with a store line on each pack, keyed like `itemKey`. */
async function openOrdersByPack(db: Db, packs: CatalogItem[]): Promise<Map<string, number>> {
  const productIds = packs.filter((p) => !p.variationId).map((p) => p.productId);
  const variationIds = packs.flatMap((p) => (p.variationId ? [p.variationId] : []));
  if (packs.length === 0) return new Map();
  const rows = await db.$queryRaw<
    { order_id: string; product_id: string | null; variation_id: string | null }[]
  >`
    SELECT DISTINCT oi.order_id, oi.product_id, oi.variation_id
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id AND o.status NOT IN ('COMPLETED', 'CANCELLED')
    WHERE oi.woo_line_item_id IS NOT NULL
      AND (oi.product_id = ANY(${productIds}::uuid[]) OR oi.variation_id = ANY(${variationIds}::uuid[]))`;
  const orders = new Map<string, Set<string>>();
  const add = (key: string, orderId: string) =>
    orders.set(key, (orders.get(key) ?? new Set()).add(orderId));
  for (const row of rows) {
    if (row.product_id) add(`${row.product_id}:`, row.order_id);
    if (row.variation_id && row.product_id) {
      add(`${row.product_id}:${row.variation_id}`, row.order_id);
    }
  }
  return new Map([...orders].map(([key, ids]) => [key, ids.size]));
}

const itemKey = (item: { productId: string; variationId: string | null }) =>
  `${item.productId}:${item.variationId ?? ""}`;

/**
 * **Packs without a kit**: products and variations named "N Pack" that no active kit has as its
 * source, with their suggested component (or none) and open orders, busiest first.
 */
export async function listKitSuggestions(db: Db, actor: Actor): Promise<KitSuggestion[]> {
  assertCan(actor, "kit.manage");
  const [catalog, kits] = await Promise.all([
    loadCatalog(db),
    db.kit.findMany({
      where: { archivedAt: null },
      select: { sourceProductId: true, sourceVariationId: true },
    }),
  ]);
  const withKit = new Set(
    kits.flatMap((k) =>
      k.sourceVariationId
        ? [`:${k.sourceVariationId}`]
        : k.sourceProductId
          ? [`${k.sourceProductId}:`]
          : [],
    ),
  );
  const hasKit = (item: CatalogItem) =>
    item.variationId ? withKit.has(`:${item.variationId}`) : withKit.has(`${item.productId}:`);
  const packs = catalog.filter((item) => packSize(item.name) !== null && !hasKit(item));
  const openOrders = await openOrdersByPack(db, packs);
  return packs
    .map((pack) => {
      const n = packSize(pack.name) as number;
      return {
        pack,
        packSize: n,
        openOrders: openOrders.get(itemKey(pack)) ?? 0,
        component: suggestComponent(pack, n, catalog),
        quantity: n,
      };
    })
    .sort((a, b) => b.openOrders - a.openOrders || a.pack.name.localeCompare(b.pack.name));
}

const KIT_NAME_MAX = 120;

/** Each entry's source name (the variation's when there is one), the kit's name. */
async function sourceNames(tx: DbTx, entries: SuggestedKitEntry[]): Promise<Map<string, string>> {
  const [products, variations] = await Promise.all([
    tx.product.findMany({
      where: { id: { in: entries.map((e) => e.sourceProductId) } },
      select: { id: true, name: true },
    }),
    tx.productVariation.findMany({
      where: {
        id: { in: entries.flatMap((e) => (e.sourceVariationId ? [e.sourceVariationId] : [])) },
      },
      select: { id: true, productId: true, name: true },
    }),
  ]);
  return new Map([
    ...products.map((p) => [`${p.id}:`, p.name] as const),
    ...variations.map((v) => [`${v.productId}:${v.id}`, v.name] as const),
  ]);
}

/**
 * **Create all suggested kits**: one kit per entry, named after its source, in one transaction.
 * Each entry goes through `kits.create`'s checks against what's there now (a kit created since the
 * list loaded, an earlier entry of this call); one that fails is skipped with its reason, and the
 * rest are still created. Each kit is audited as `kit.create` with `bulk: true` and queues its own
 * re-resolution.
 */
export async function createSuggestedKits(
  db: Db,
  actor: Actor,
  input: CreateSuggestedKitsInput,
): Promise<CreateSuggestedKitsResult> {
  assertCan(actor, "kit.manage");
  const { idempotencyKey, entries } = CreateSuggestedKitsInput.parse(input);
  try {
    return await db.$transaction(
      (tx) =>
        withIdempotency(tx, idempotencyKey, "kits.createSuggested", actor, async () => {
          const names = await sourceNames(tx, entries);
          const now = new Date();
          const created: KitDto[] = [];
          let impact = noImpact;
          const skipped: CreateSuggestedKitsResult["skipped"] = [];
          for (const entry of entries) {
            const source = {
              productId: entry.sourceProductId,
              variationId: entry.sourceVariationId,
            };
            const name = names.get(itemKey(source))?.trim().slice(0, KIT_NAME_MAX).trim() || null;
            if (!name) {
              skipped.push({ entry, name: null, reason: "errors.kits.itemNotFound" });
              continue;
            }
            // A savepoint per entry: a unique index that loses a race fails this entry, not the call.
            await tx.$executeRaw`SAVEPOINT suggested_kit`;
            try {
              const kit = await insertKit(
                tx,
                actor,
                {
                  name,
                  source,
                  components: [
                    {
                      productId: entry.componentProductId,
                      variationId: entry.componentVariationId,
                      quantity: entry.quantity,
                    },
                  ],
                },
                { bulk: true },
              );
              impact = addImpact(impact, await saveImpact(tx, kit.id, now));
              await tx.$executeRaw`RELEASE SAVEPOINT suggested_kit`;
              created.push(kit);
            } catch (error) {
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT suggested_kit`;
              const refusal = uniqueRefusal(error);
              if (!(refusal instanceof AppError)) throw refusal;
              skipped.push({ entry, name, reason: refusal.messageKey });
            }
          }
          return { created, skipped, impact };
        }),
      { timeout: 60_000 },
    );
  } catch (error) {
    // A double submit: the other call created the kits, and this one ran into its key.
    const winner = await raceWinner<CreateSuggestedKitsResult>(
      db,
      idempotencyKey,
      "kits.createSuggested",
      actor,
    );
    if (winner) return winner;
    throw error;
  }
}
