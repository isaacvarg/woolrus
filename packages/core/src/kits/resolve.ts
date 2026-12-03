import type { DbTx, Prisma } from "@woolrus/db";
import { recordAudit } from "../audit";
import { systemActor } from "../permissions";

// Resolution (SPEC-kits "Resolution"): a store line whose product or variation is an active kit's
// source becomes a sold-as line, and its kit's components become component lines the floor works.
// `buildComponents` is the only writer of component lines: `resolveLines` and corrections
// (`correct.ts`) call it.

export const storeLineSelect = {
  id: true,
  productId: true,
  variationId: true,
  quantity: true,
  unitPriceCents: true,
  kitId: true,
  kitVersion: true,
  kitResolution: true,
  components: {
    orderBy: { createdAt: "asc" },
    select: { productId: true, variationId: true, quantity: true },
  },
} satisfies Prisma.OrderItemSelect;

export type StoreLine = Prisma.OrderItemGetPayload<{ select: typeof storeLineSelect }>;

const itemSelect = { name: true, sku: true, imageUrl: true, priceCents: true } as const;

export const kitSelect = {
  id: true,
  name: true,
  version: true,
  sourceProductId: true,
  sourceVariationId: true,
  components: {
    orderBy: { position: "asc" },
    select: {
      productId: true,
      variationId: true,
      quantity: true,
      product: { select: itemSelect },
      variation: { select: { ...itemSelect, attributes: true } },
    },
  },
} satisfies Prisma.KitSelect;

export type ActiveKit = Prisma.KitGetPayload<{ select: typeof kitSelect }>;

/** A component line as the audit row records it; `name` only on the components built. */
export type ComponentQuantity = {
  productId: string | null;
  variationId: string | null;
  quantity: number;
  name?: string;
};

/**
 * Resolves the order's store lines (`lineIds` narrows them) against the active kits. A line
 * marked `MANUAL` is skipped, and a line already built from the same kit, version and quantity is
 * left as it is, so a re-run writes nothing. Callers decide which lines may change
 * (SPEC-kits "Which lines can change"); at import every line can. Returns the lines it changed.
 */
export async function resolveLines(
  tx: DbTx,
  orderId: string,
  { lineIds, now }: { lineIds?: readonly string[]; now: Date },
): Promise<string[]> {
  const lines = await tx.orderItem.findMany({
    where: {
      orderId,
      wooLineItemId: { not: null },
      ...(lineIds ? { id: { in: [...lineIds] } } : {}),
    },
    orderBy: { createdAt: "asc" },
    select: storeLineSelect,
  });
  const open = lines.filter((l) => l.kitResolution !== "MANUAL");
  if (open.length === 0) return [];

  const kits = await activeKitsFor(tx, open);
  const changed: string[] = [];
  for (const line of open) {
    const kit =
      (line.variationId && kits.byVariation.get(line.variationId)) ||
      (line.productId && kits.byProduct.get(line.productId)) ||
      null;
    if (await resolveLine(tx, orderId, line, kit, now)) changed.push(line.id);
  }
  return changed;
}

async function activeKitsFor(tx: DbTx, lines: readonly StoreLine[]) {
  const variationIds = lines.flatMap((l) => l.variationId ?? []);
  const productIds = lines.flatMap((l) => l.productId ?? []);
  const kits = await tx.kit.findMany({
    where: {
      archivedAt: null,
      OR: [{ sourceVariationId: { in: variationIds } }, { sourceProductId: { in: productIds } }],
    },
    select: kitSelect,
  });
  const byVariation = new Map<string, ActiveKit>();
  const byProduct = new Map<string, ActiveKit>();
  for (const kit of kits) {
    if (kit.sourceVariationId) byVariation.set(kit.sourceVariationId, kit);
    if (kit.sourceProductId) byProduct.set(kit.sourceProductId, kit);
  }
  return { byVariation, byProduct };
}

async function resolveLine(
  tx: DbTx,
  orderId: string,
  line: StoreLine,
  kit: ActiveKit | null,
  now: Date,
): Promise<boolean> {
  const before = line.components.map(componentQuantity);
  if (!kit) {
    // No kit (any more): a plain line, as before kits.
    if (line.kitId === null && line.kitResolution === null && before.length === 0) return false;
    await tx.orderItem.deleteMany({ where: { soldAsId: line.id } });
    await tx.orderItem.update({
      where: { id: line.id },
      data: { kitId: null, kitVersion: null, kitResolution: null },
    });
    await audit(tx, orderId, line, { kitId: line.kitId, before, kit: null, after: [] }, now);
    return true;
  }

  const after = componentsFor(line, kit);
  if (
    line.kitId === kit.id &&
    line.kitVersion === kit.version &&
    line.kitResolution === "AUTO" &&
    sameComponents(before, after)
  ) {
    return false;
  }

  await buildComponents(tx, orderId, line, kit);
  await tx.orderItem.update({
    where: { id: line.id },
    data: { kitId: kit.id, kitVersion: kit.version, kitResolution: "AUTO" },
  });
  await audit(
    tx,
    orderId,
    line,
    { kitId: line.kitId, before, kit: { id: kit.id, name: kit.name, version: kit.version }, after },
    now,
  );
  return true;
}

/** What `kit` builds for `line`: each component × the line's quantity, as audit rows record it. */
export const componentsFor = (line: { quantity: number }, kit: ActiveKit): ComponentQuantity[] =>
  kit.components.map((c) => ({
    productId: c.productId,
    variationId: c.variationId,
    quantity: c.quantity * line.quantity,
    name: (c.variation ?? c.product).name,
  }));

/**
 * Replaces the line's component lines with `kit`'s, priced from the line (`splitPackPrice`). The
 * caller sets the line's own kit fields.
 */
export async function buildComponents(
  tx: DbTx,
  orderId: string,
  line: Pick<StoreLine, "id" | "quantity" | "unitPriceCents">,
  kit: ActiveKit,
): Promise<void> {
  const prices = splitPackPrice(
    line.unitPriceCents,
    kit.components.map((c) => ({
      quantity: c.quantity,
      priceCents: c.variation?.priceCents ?? c.product.priceCents,
    })),
  );
  await tx.orderItem.deleteMany({ where: { soldAsId: line.id } });
  for (const [i, c] of kit.components.entries()) {
    const item = c.variation ?? c.product;
    await tx.orderItem.create({
      data: {
        orderId,
        soldAsId: line.id,
        productId: c.productId,
        variationId: c.variationId,
        name: item.name,
        sku: item.sku ?? c.product.sku,
        imageUrl: item.imageUrl ?? c.product.imageUrl,
        attributes: (c.variation?.attributes ?? []) as Prisma.InputJsonValue,
        quantity: c.quantity * line.quantity,
        unitPriceCents: prices[i] ?? 0,
        metaData: { kitId: kit.id, kitVersion: kit.version },
      },
    });
  }
}

export const componentQuantity = (c: ComponentQuantity): ComponentQuantity => ({
  productId: c.productId,
  variationId: c.variationId,
  quantity: c.quantity,
});

const componentKey = (c: ComponentQuantity) => `${c.productId ?? ""}:${c.variationId ?? ""}`;

/**
 * The same items in the same quantities, in any order: component lines read back by `createdAt`,
 * which lines built in one transaction can share, so their order says nothing.
 */
function sameComponents(a: readonly ComponentQuantity[], b: readonly ComponentQuantity[]) {
  if (a.length !== b.length) return false;
  const quantities = new Map(b.map((c) => [componentKey(c), c.quantity]));
  return (
    quantities.size === b.length && a.every((c) => quantities.get(componentKey(c)) === c.quantity)
  );
}

/**
 * Each component's unit price: one pack's price split across the kit's components in proportion
 * to each component's own store price × its quantity, evenly with no prices (SPEC-kits "Customs,
 * prices and weights"). Every component but the first gets a whole number of cents per unit,
 * rounded down; the first takes what's left of the pack price, so the components add up to the
 * pack exactly whenever that remainder divides over the first component's quantity (always, for a
 * one-component kit whose price divides by its quantity). Otherwise the first rounds to the nearest
 * cent.
 */
export function splitPackPrice(
  packCents: number,
  components: readonly { quantity: number; priceCents: number | null }[],
): number[] {
  const weights = components.map((c) => (c.priceCents ?? 0) * c.quantity);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const units = components.reduce((sum, c) => sum + c.quantity, 0);
  const share = (i: number, c: { quantity: number }) =>
    total > 0 ? ((weights[i] ?? 0) / total) * packCents : (c.quantity / units) * packCents;

  const prices = components.map((c, i) => (i === 0 ? 0 : Math.floor(share(i, c) / c.quantity)));
  const [first] = components;
  if (!first) return [];
  const rest = components.reduce(
    (sum, c, i) => sum + (i === 0 ? 0 : (prices[i] ?? 0) * c.quantity),
    0,
  );
  prices[0] = Math.max(Math.round((packCents - rest) / first.quantity), 0);
  return prices;
}

async function audit(
  tx: DbTx,
  orderId: string,
  line: StoreLine,
  change: {
    kitId: string | null;
    before: ComponentQuantity[];
    kit: { id: string; name: string; version: number } | null;
    after: ComponentQuantity[];
  },
  at: Date,
): Promise<void> {
  await recordAudit(tx, systemActor, {
    entityType: "OrderItem",
    entityId: line.id,
    orderId,
    action: "orderItem.kitResolve",
    before: {
      kitId: change.kitId,
      kitVersion: line.kitVersion,
      components: change.before,
    } as Prisma.InputJsonValue,
    after: {
      kitId: change.kit?.id ?? null,
      kitName: change.kit?.name ?? null,
      kitVersion: change.kit?.version ?? null,
      quantity: line.quantity,
      components: change.after,
    } as Prisma.InputJsonValue,
    at,
  });
}
