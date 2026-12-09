import type {
  CarrierService,
  Db,
  LabelStatus,
  Order,
  OrderItem,
  Package,
  PickStatus,
  Prisma,
  ShippingCarrier,
  ShippingProviderId,
  ShippingRate,
  WorkflowStatus,
} from "@woolrus/db";
import { orderAddressKey } from "../src/combine/address-key";
import { defaultZone } from "../src/zones/service";

/**
 * Builders for orders in any state, shared by workflow tests (and later picking/packing/qa).
 * Defaults describe a plain pending order; each option only overrides what a test cares about.
 */

export type LineSize = { weightOz: number; lengthIn: number; widthIn: number; heightIn: number };

export type LineSpec = {
  sku?: string;
  name?: string;
  quantity?: number;
  /** False for products never handled on the floor (Rush Order). */
  physical?: boolean;
  pickStatus?: PickStatus;
  /** Defaults to `quantity` when PICKED or SUBSTITUTED, else 0. */
  pickedQuantity?: number;
  voids?: { quantity: number; undone?: boolean }[];
  /** Line has no product row (deleted in Woo). */
  noProduct?: boolean;
  /** The product's bin location. */
  bin?: string;
  /** The product's barcode. */
  barcode?: string;
  /** Gives the line a variation of its product, with these codes. */
  variation?: { sku?: string; barcode?: string } & Partial<LineSize>;
  /** The product's customs data (FR-SHIP-13). */
  customs?: { hsCode?: string; countryOfOrigin?: string; customsDescription?: string };
  unitPriceCents?: number;
  /** The product's weight and dimensions (oz, in); unset fields stay null. */
  size?: Partial<LineSize>;
  imageUrl?: string;
  /** Variation attributes and product options, as sync stores them (raw JSON). */
  attributes?: unknown;
  /** The same product and variation as this line (of another order), instead of new ones. */
  sameAs?: Pick<OrderItem, "productId" | "variationId" | "name" | "sku">;
};

export type PackageSpec = {
  /** Lines by index into `lines`. */
  items?: { line: number; quantity: number; verified?: boolean }[];
  /** False: no box and no override dimensions. */
  boxed?: boolean;
  /** Override dimensions instead of a box. */
  dimensions?: { lengthIn: number; widthIn: number; heightIn: number };
  /** A freight pallet: no box, 48 × 40 × 50 in unless `dimensions` says otherwise. */
  pallet?: boolean;
  weightOz?: number | null;
  rates?: { selected?: boolean }[];
  label?: LabelStatus | null;
};

export type OrderSpec = Partial<
  Pick<
    Order,
    | "status"
    | "version"
    | "priority"
    | "number"
    | "customerName"
    | "shippingMethod"
    | "orderedAt"
    | "statusChangedAt"
    | "claimedById"
    | "claimedAt"
    | "holdReason"
    | "heldFromStatus"
  >
> & {
  /** Defaults to the default zone (Standard). */
  zoneId?: string;
  /** Defaults to 1 Main St, Austin; `addressKey` is set from it as import does. */
  shippingAddress?: Record<string, string>;
  lines?: LineSpec[];
  packages?: PackageSpec[];
};

export type BuiltOrder = { order: Order; items: OrderItem[]; packages: Package[] };

let seq = 0;
const next = () => {
  seq += 1;
  return (Date.now() % 1_000_000_000) + seq;
};

const address = {
  name: "Test Customer",
  address1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

export async function createOrder(db: Db, spec: OrderSpec = {}): Promise<BuiltOrder> {
  const { lines = [{}], packages: packageSpecs = [], ...fields } = spec;
  const id = next();
  const status: WorkflowStatus = fields.status ?? "PENDING";

  const zoneId = fields.zoneId ?? (await defaultZone(db)).id;

  const order = await db.order.create({
    data: {
      wooOrderId: id,
      zoneId,
      number: fields.number ?? String(id),
      wooStatus: "processing",
      currency: "USD",
      customerName: fields.customerName ?? "Test Customer",
      customerEmail: "customer@example.test",
      shippingAddress: fields.shippingAddress ?? address,
      billingAddress: address,
      addressKey: orderAddressKey({
        shipTo: null,
        shippingAddress: fields.shippingAddress ?? address,
      }),
      totalCents: 2500,
      shippingMethod: fields.shippingMethod ?? "Flat rate",
      orderedAt: fields.orderedAt ?? new Date(),
      wooModifiedAt: new Date(),
      syncedAt: new Date(),
      rawPayload: {},
      status,
      statusChangedAt: fields.statusChangedAt ?? new Date(),
      priority: fields.priority ?? 0,
      version: fields.version ?? 1,
      claimedById: fields.claimedById ?? null,
      claimedAt: fields.claimedAt ?? (fields.claimedById ? new Date() : null),
      holdReason: fields.holdReason ?? null,
      heldFromStatus: fields.heldFromStatus ?? null,
      completedAt: status === "COMPLETED" ? new Date() : null,
    },
  });

  const items: OrderItem[] = [];
  for (const line of lines) items.push(await createLine(db, order.id, line));

  const packages: Package[] = [];
  for (const [index, pkg] of packageSpecs.entries()) {
    packages.push(await createPackage(db, order.id, index + 1, pkg, items));
  }

  return { order, items, packages };
}

async function createLine(db: Db, orderId: string, line: LineSpec): Promise<OrderItem> {
  const n = next();
  const quantity = line.quantity ?? 1;
  const name = line.name ?? line.sameAs?.name ?? `Product ${n}`;
  const sku = line.sku ?? line.sameAs?.sku ?? `SKU-${n}`;
  const pickStatus = line.pickStatus ?? "PENDING";
  const picked = pickStatus === "PICKED" || pickStatus === "SUBSTITUTED";

  const product =
    line.noProduct || line.sameAs
      ? null
      : await db.product.create({
          data: {
            wooProductId: n,
            type: "simple",
            name,
            sku,
            physical: line.physical ?? true,
            binLocation: line.bin ?? null,
            barcode: line.barcode ?? null,
            ...line.size,
            ...line.customs,
            rawPayload: {},
            syncedAt: new Date(),
          },
        });
  const variation =
    product && line.variation
      ? await db.productVariation.create({
          data: {
            productId: product.id,
            wooVariationId: n,
            name,
            sku: line.variation.sku ?? null,
            barcode: line.variation.barcode ?? null,
            weightOz: line.variation.weightOz,
            lengthIn: line.variation.lengthIn,
            widthIn: line.variation.widthIn,
            heightIn: line.variation.heightIn,
            attributes: [],
            rawPayload: {},
            syncedAt: new Date(),
          },
        })
      : null;

  const item = await db.orderItem.create({
    data: {
      orderId,
      wooLineItemId: n,
      productId: line.sameAs ? line.sameAs.productId : (product?.id ?? null),
      variationId: line.sameAs ? line.sameAs.variationId : (variation?.id ?? null),
      name,
      sku,
      quantity,
      unitPriceCents: line.unitPriceCents ?? 1000,
      imageUrl: line.imageUrl ?? null,
      pickStatus,
      pickedQuantity: line.pickedQuantity ?? (picked ? quantity : 0),
      pickedAt: picked ? new Date() : null,
      ...(line.attributes === undefined ? {} : { attributes: line.attributes as never }),
    },
  });

  for (const v of line.voids ?? []) {
    await db.itemVoid.create({
      data: {
        orderId,
        orderItemId: item.id,
        quantity: v.quantity,
        reason: "test void",
        stage: "PICKING",
        undoneAt: v.undone ? new Date() : null,
      },
    });
  }
  return item;
}

async function createPackage(
  db: Db,
  orderId: string,
  number: number,
  spec: PackageSpec,
  items: OrderItem[],
): Promise<Package> {
  const boxed = spec.pallet ? false : (spec.boxed ?? !spec.dimensions);
  const dimensions =
    spec.dimensions ?? (spec.pallet ? { lengthIn: 48, widthIn: 40, heightIn: 50 } : undefined);
  const box = boxed
    ? await db.box.create({
        data: { name: `Box ${next()}`, lengthIn: 10, widthIn: 8, heightIn: 4 },
      })
    : null;

  const pkg = await db.package.create({
    data: {
      orderId,
      number,
      kind: spec.pallet ? "PALLET" : "BOX",
      boxId: box?.id ?? null,
      weightOz: spec.weightOz === undefined ? 16 : spec.weightOz,
      ...dimensions,
    },
  });

  for (const it of spec.items ?? []) {
    const orderItem = items[it.line];
    if (!orderItem) throw new Error(`createOrder: package refers to missing line ${it.line}`);
    await db.packageItem.create({
      data: {
        packageId: pkg.id,
        orderItemId: orderItem.id,
        quantity: it.quantity,
        qaVerifiedAt: it.verified ? new Date() : null,
        qaVerifiedQuantity: it.verified ? it.quantity : 0,
      },
    });
  }

  for (const rate of spec.rates ?? []) {
    await createRate(db, pkg.id, { selected: rate.selected });
  }

  if (spec.label) {
    await db.shippingLabel.create({
      data: {
        orderId,
        status: spec.label,
        provider: "SHIPSTATION",
        idempotencyKey: `label-${next()}`,
        carrierCode: "usps",
        serviceCode: "usps_ground_advantage",
        currency: "USD",
        packages: { create: { packageId: pkg.id, position: 1 } },
      },
    });
  }
  return pkg;
}

/** A carrier with one service, both enabled. */
export async function createCarrierService(
  db: Db,
  provider: ShippingProviderId = "SHIPSTATION",
): Promise<{ carrier: ShippingCarrier; service: CarrierService }> {
  const carrier = await db.shippingCarrier.create({
    data: { provider, externalId: `se-${next()}`, code: "usps", name: "USPS", enabled: true },
  });
  const service = await db.carrierService.create({
    data: {
      carrierId: carrier.id,
      code: "usps_ground_advantage",
      name: "USPS Ground Advantage",
      domestic: true,
      international: false,
      enabled: true,
    },
  });
  return { carrier, service };
}

/**
 * A rate for a package, in its single-package rate set unless `rateSetId` is given, on a new carrier
 * and service unless `carrierId` and `serviceId` are given.
 */
export async function createRate(
  db: Db,
  packageId: string,
  overrides: Partial<Prisma.ShippingRateUncheckedCreateInput> = {},
): Promise<ShippingRate> {
  let { carrierId, serviceId } = overrides;
  if (!carrierId || !serviceId) {
    const { carrier, service } = await createCarrierService(db, overrides.provider);
    carrierId = carrier.id;
    serviceId = service.id;
  }
  const rateSetId = overrides.rateSetId ?? (await singleRateSetId(db, packageId));
  return db.shippingRate.create({
    data: {
      provider: "SHIPSTATION",
      providerRateId: `rate-${next()}`,
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      serviceName: "USPS Ground Advantage",
      amountCents: 650,
      currency: "USD",
      ...overrides,
      carrierId,
      serviceId,
      rateSetId,
    },
  });
}

/**
 * The package's single-package rate set, made as a rate fetch makes it (in the order's current
 * generation, with the package's rate state) when it has none yet.
 */
export async function singleRateSetId(db: Db, packageId: string): Promise<string> {
  const pkg = await db.package.findUniqueOrThrow({
    where: { id: packageId },
    select: {
      orderId: true,
      number: true,
      ratesStatus: true,
      rateErrors: true,
      ratesFetchedAt: true,
      order: { select: { rateGeneration: true } },
    },
  });
  const set = await db.rateSet.upsert({
    where: { orderId_key: { orderId: pkg.orderId, key: String(pkg.number) } },
    create: {
      orderId: pkg.orderId,
      key: String(pkg.number),
      generation: pkg.order.rateGeneration,
      ratesStatus: pkg.ratesStatus,
      rateErrors: pkg.rateErrors as Prisma.InputJsonValue,
      fetchedAt: pkg.ratesFetchedAt,
      packages: { create: { packageId } },
    },
    update: {},
    select: { id: true },
  });
  return set.id;
}

/** A rate set over several of an order's packages (a grouping), keyed by their numbers. */
export async function createRateSet(
  db: Db,
  orderId: string,
  packages: readonly { id: string; number: number }[],
) {
  return db.rateSet.create({
    data: {
      orderId,
      generation: 0,
      key: packages
        .map((p) => p.number)
        .sort((a, b) => a - b)
        .join("+"),
      packages: { create: packages.map((p) => ({ packageId: p.id })) },
    },
  });
}

/** Where-clause for a box's own rates: those of its single-package rate set. */
export function boxRates(packageId: string | undefined) {
  if (!packageId) throw new Error("boxRates: no package");
  return {
    rateSet: { packages: { every: { packageId } } },
  } satisfies Prisma.ShippingRateWhereInput;
}
