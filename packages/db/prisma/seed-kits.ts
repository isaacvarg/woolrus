import type { Db, Prisma } from "../src/index";
import { defaultZoneId } from "./seed-orders";

// Kits dev data (SPEC-kits "Files expected to change", #306): the store's 4-pack and 3-pack kits,
// and a Pending order with 2 × the 4-pack, resolved into 8 gallons as import would resolve it (this
// package can't call core's `resolveLines`; core's demo-kits test checks the two agree). Dev stack
// only, like the other demo data. Re-running adds what's missing and never resets what someone
// changed.

// Demo ids sit after the freight demo orders' 9,500,000+ range.
const ID_BASE = 9_700_000;
export const DEMO_PACK_ORDER = ID_BASE + 1;

type DemoItem = { sku: string; name: string; priceCents: number; weightOz: number };

// The dev store has most of these (SPEC-kits "Assumptions"); the seed adds only the ones missing.
const items = {
  fourPack: {
    sku: "BASE1548F",
    name: "Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons",
    priceCents: 13600,
    weightOz: 608,
  },
  gallon: {
    sku: "BASE1548G",
    name: "Luxurious Bath & Shower Gel Base | 8lb Gallon",
    priceCents: 3400,
    weightOz: 152,
  },
  threePack: {
    sku: "MP-004P3",
    name: "White Melt & Pour Glycerin Soap Base | 3 Pack 20lb Blocks",
    priceCents: 24600,
    weightOz: 1056,
  },
  block: {
    sku: "MP-004B",
    name: "White Melt & Pour Glycerin Soap Base | 20lb Block",
    priceCents: 8600,
    weightOz: 368,
  },
} satisfies Record<string, DemoItem>;

const PER_PACK = 4;

const kits = [
  { source: "fourPack", component: "gallon", quantity: PER_PACK },
  { source: "threePack", component: "block", quantity: 3 },
] as const;

type Product = { id: string; name: string; sku: string | null; priceCents: number | null };

/** The store's product with this SKU, or a demo one when the store hasn't got it. */
async function productFor(db: Db, item: DemoItem, index: number): Promise<Product> {
  const select = { id: true, name: true, sku: true, priceCents: true } as const;
  const existing = await db.product.findFirst({
    where: { sku: item.sku },
    orderBy: { createdAt: "asc" },
    select,
  });
  if (existing) return existing;
  return db.product.create({
    data: {
      wooProductId: ID_BASE + index + 1,
      type: "simple",
      name: item.name,
      sku: item.sku,
      priceCents: item.priceCents,
      weightOz: item.weightOz,
      rawPayload: { demo: true },
      syncedAt: new Date(),
    },
    select,
  });
}

const kitSelect = {
  id: true,
  name: true,
  version: true,
  components: { select: { productId: true, variationId: true, quantity: true } },
} as const;

type Kit = Prisma.KitGetPayload<{ select: typeof kitSelect }>;

/**
 * The active kit for `source`, created (named after it) when there's none. None when another
 * active kit already has that name (hand-made for another source): it's left as it is.
 */
async function kitFor(
  db: Db,
  source: Product,
  component: Product,
  quantity: number,
): Promise<{ kit: Kit | null; created: boolean }> {
  const existing = await db.kit.findFirst({
    where: { sourceProductId: source.id, archivedAt: null },
    select: kitSelect,
  });
  if (existing) return { kit: existing, created: false };
  const named = await db.kit.findFirst({
    where: { name: { equals: source.name, mode: "insensitive" }, archivedAt: null },
  });
  if (named) return { kit: null, created: false };
  const kit = await db.kit.create({
    data: {
      name: source.name,
      sourceProductId: source.id,
      components: { create: [{ productId: component.id, quantity, position: 0 }] },
    },
    select: kitSelect,
  });
  return { kit, created: true };
}

const address: Prisma.InputJsonObject = {
  name: "Jabonería Luna",
  address1: "18 Soap Works Rd",
  city: "Austin",
  state: "TX",
  postalCode: "78702",
  country: "US",
};

/** Adds the kits dev data that's missing; returns how many kits it added. */
export async function seedDemoKits(db: Db, { now = new Date() }: { now?: Date } = {}) {
  const products = {} as Record<keyof typeof items, Product>;
  for (const [index, [key, item]] of Object.entries(items).entries()) {
    products[key as keyof typeof items] = await productFor(db, item, index);
  }

  let added = 0;
  let fourPackKit: Kit | null = null;
  for (const { source, component, quantity } of kits) {
    const { kit, created } = await kitFor(db, products[source], products[component], quantity);
    if (created) added += 1;
    if (source === "fourPack") fourPackKit = kit;
  }

  // Only from a kit that is 4 × the gallon: one someone changed would resolve to something else.
  const [only, ...more] = fourPackKit?.components ?? [];
  const isGallons =
    more.length === 0 &&
    only?.productId === products.gallon.id &&
    only.variationId === null &&
    only.quantity === PER_PACK;
  if (
    fourPackKit &&
    isGallons &&
    !(await db.order.findUnique({ where: { wooOrderId: DEMO_PACK_ORDER } }))
  ) {
    await createPackOrder(db, products.fourPack, products.gallon, fourPackKit, now);
  }
  return added;
}

/** 2 × the 4-pack, Pending, with its 8 gallons and the import's resolution in History. */
async function createPackOrder(db: Db, pack: Product, gallon: Product, kit: Kit, now: Date) {
  const orderedAt = new Date(now.getTime() - 2 * 3_600_000);
  const packCents = pack.priceCents ?? items.fourPack.priceCents;
  const per = PER_PACK;
  await db.$transaction(async (tx) => {
    const order = await tx.order.create({
      data: {
        zoneId: await defaultZoneId(tx),
        wooOrderId: DEMO_PACK_ORDER,
        number: "9701",
        wooStatus: "processing",
        currency: "USD",
        customerName: "Jabonería Luna",
        customerEmail: "pedidos@jaboneria.example.test",
        shippingAddress: address,
        billingAddress: address,
        totalCents: 2 * packCents,
        shippingMethod: "Flat rate",
        orderedAt,
        wooModifiedAt: orderedAt,
        syncedAt: orderedAt,
        rawPayload: { demo: true },
        status: "PENDING",
        statusChangedAt: orderedAt,
      },
    });
    const line = await tx.orderItem.create({
      data: {
        orderId: order.id,
        wooLineItemId: ID_BASE + 100,
        productId: pack.id,
        name: pack.name,
        sku: pack.sku,
        quantity: 2,
        unitPriceCents: packCents,
        kitId: kit.id,
        kitVersion: kit.version,
        kitResolution: "AUTO",
      },
    });
    // As core's `buildComponents` writes it: one kit component, so the pack price splits evenly.
    await tx.orderItem.create({
      data: {
        orderId: order.id,
        soldAsId: line.id,
        productId: gallon.id,
        name: gallon.name,
        sku: gallon.sku,
        attributes: [],
        quantity: 2 * per,
        unitPriceCents: Math.round(packCents / per),
        metaData: { kitId: kit.id, kitVersion: kit.version },
      },
    });
    await tx.orderStageEvent.create({
      data: { orderId: order.id, fromStatus: null, toStatus: "PENDING", at: orderedAt },
    });
    // The import's resolution, as core's `resolveLines` records it (system actor: no user).
    await tx.auditEvent.create({
      data: {
        entityType: "OrderItem",
        entityId: line.id,
        orderId: order.id,
        action: "orderItem.kitResolve",
        before: { kitId: null, kitVersion: null, components: [] },
        after: {
          kitId: kit.id,
          kitName: kit.name,
          kitVersion: kit.version,
          quantity: 2,
          components: [
            { productId: gallon.id, variationId: null, quantity: 2 * per, name: gallon.name },
          ],
        },
        at: orderedAt,
      },
    });
  });
}
